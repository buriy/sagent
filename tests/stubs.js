// Test fixture: a temporary HOME with profile keys, stub agent CLIs and a PATH that has
// node but no real agent. A stub records its arguments and environment in $HOME, then
// waits for $HOME/stop when STUB_WAIT is set, and exits with STUB_EXIT.
import {chmodSync, mkdirSync, mkdtempSync, rmSync, symlinkSync, writeFileSync} from "node:fs";
import {onPath} from "../core/launcher.js";
import {tmpdir} from "node:os";
import {join, resolve} from "node:path";

export const repoBin = resolve("bin");
export const launchers = [["scodex-cli", "scodex", "codex"], ["sclaude-cli", "sclaude", "claude"], ["sgrok-cli", "sgrok", "grok"]];
const defaultKeys = {
  scodex: "BASE_URL=https://aimos.example/v1\nKEY=k\n",
  scodex2: "BASE_URL=https://aimos.example/v1\nKEY=k\n",
  sclaude: "BASE_URL=https://aimos.example\nKEY=k\n",
  sgrok: "BASE_URL=https://aimos.example/v1\nKEY=k\nMODEL=m\n",
};

function stub(dir, cli) {
  mkdirSync(dir, {recursive: true});
  writeFileSync(join(dir, cli), `#!/bin/sh
printf '%s\\n' "$0" "$@" > "$HOME/args.${cli}"
node -e 'process.stdout.write(JSON.stringify(process.env))' > "$HOME/env.${cli}"
if [ -n "$STUB_WAIT" ]; then while [ ! -e "$HOME/stop" ]; do sleep 0.1; done; fi
exit \${STUB_EXIT:-0}
`);
  chmodSync(join(dir, cli), 0o755);
}

// dirs: where the stub CLIs live — "path" (on PATH), "home-bin" (~/bin) or "nvm".
export function fixture({clis = ["codex", "claude", "grok"], dirs = ["path"], keys = {}} = {}) {
  const dir = mkdtempSync(join(tmpdir(), "sagent-launch-"));
  const work = join(dir, "work");
  mkdirSync(work);
  const nodeBin = join(dir, "node-bin");
  mkdirSync(nodeBin);
  symlinkSync(process.execPath, join(nodeBin, "node"));
  symlinkSync(onPath("screen", process.env.PATH), join(nodeBin, "screen"));
  const places = {path: join(dir, "stub-bin"), "home-bin": join(dir, "bin"), nvm: join(dir, ".nvm/versions/node/v22.0.0/bin")};
  for (const d of dirs) for (const cli of clis) stub(places[d], cli);
  for (const [profile, text] of Object.entries({...defaultKeys, ...keys}))
    if (text) writeFileSync(join(dir, "." + profile + ".key"), text, {mode: 0o600});
  const env = {HOME: dir, PATH: [repoBin, places.path, nodeBin, "/usr/bin", "/bin"].join(":"), LANG: "C.UTF-8", SAGENT_WORKDIR: work};
  const acp = {...env, SAGENT_ACP_ROOT: join(dir, ".sagent/acp/t")};
  return {dir, work, env, acp, places, done: () => rmSync(dir, {recursive: true, force: true})};
}
