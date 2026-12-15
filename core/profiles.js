import {spawnSync} from "node:child_process";
import {homedir} from "node:os";
import {harnesses} from "./harness.js";

// A profile is offered only when its launcher accepts it: `--check` runs the launcher's own
// key file, agent CLI (from PATH under SAGENT_ACP_ROOT) and prerequisite checks, so the list
// and the launch agree. Sessions pass their directory as AIMOS_WORKDIR; the check does too.
export function availableProfiles(env = process.env) {
  const workdir = env.SAGENT_WORKDIR || homedir();
  return Object.entries(harnesses).filter(([, h]) => {
    const result = spawnSync(h.launcher, ["--check", h.launchProfile], {
      env: {...env, AIMOS_WORKDIR: workdir}, stdio: "ignore", timeout: 10000,
    });
    return result.status === 0;
  }).map(([value, h]) => ({value, name: h.name}));
}
