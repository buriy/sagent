// Darwin exposes process ancestry and open files separately. Never read a
// command line or environment to infer a launcher's session or credentials.
import {execFileSync} from "node:child_process";
import {closeSync, constants, openSync, statSync} from "node:fs";
import {basename, isAbsolute} from "node:path";
import {setTimeout as delay} from "node:timers/promises";

function inspect(program, args) {
  return execFileSync(program, args, {encoding:"utf8", timeout:3000, maxBuffer:8 * 1024 * 1024,
    env:{...process.env, LC_ALL:"C"}, stdio:["ignore","pipe","pipe"]});
}

export function supportsScreenQueries(version) {
  const match = /^Screen version (\d+)\.(\d+)\./.exec(version);
  return !!match && (+match[1] > 4 || (+match[1] === 4 && +match[2] >= 6));
}

let checkedScreen = false;
export function checkScreen() {
  if (checkedScreen) return;
  if (!supportsScreenQueries(inspect("screen", ["-v"])))
    throw new Error("sagent requires GNU Screen with -Q. Run brew install screen and put the Homebrew bin directory first in PATH.");
  checkedScreen = true;
}

// The registered command may be the npm launcher of the native Codex CLI.
// Stop at the first matching process on each branch, before any agent tools.
export function macProcess(record, name, output) {
  const processes = new Map();
  for (const line of output.split("\n")) {
    const row = /^\s*(\d+)\s+(\d+)\s+(\S+)\s+(.+?)\s*$/.exec(line);
    if (row) processes.set(+row[1], {pid:+row[1], parent:+row[2], tty:row[3], command:row[4]});
  }
  const screen = processes.get(record.screen_pid);
  const agent = processes.get(record.agent_pid);
  if (!screen || !/^screen(?:-\d+(?:\.\d+)+)?$/i.test(screen.command) || !agent || !/^ttys\d+$/.test(agent.tty) ||
      !/^\d+$/.test(String(record.window)) || agent.parent !== record.launcher_pid) return;
  const ancestors = new Set();
  for (let p = agent; p !== screen; p = processes.get(p.parent)) {
    if (!p || p.tty !== agent.tty || ancestors.has(p.pid)) return;
    ancestors.add(p.pid);
  }
  const matches = [];
  function visit(p) {
    if (p.tty !== agent.tty) return;
    if (p.command === name || (name !== "codex" && p === agent && p.command === "node")) {
      matches.push(p);
      return;
    }
    for (const child of processes.values()) if (child.parent === p.pid) visit(child);
  }
  visit(agent);
  if (matches.length !== 1) return;
  return {pid:matches[0].pid, window:String(record.window), ownerThreadId:record.owner_thread_id ?? undefined,
    tty:"/dev/" + agent.tty, configDir:record.config_dir};
}

// -F0 terminates fields with NUL and sets with newline. Spaces and newlines
// in file names are data, and descriptors from different PIDs must stay apart.
export function macFiles(output) {
  const files = [];
  let pid, file;
  for (const field of output.split("\0")) {
    const token = field.replace(/^\n/, "");
    const value = token.slice(1);
    switch (token[0]) {
      case "p": pid = Number(value); file = undefined; break;
      case "f": file = {pid, fd:value}; files.push(file); break;
      case "n": if (file) file.path = value; break;
      case "i": if (file) file.inode = value; break;
    }
  }
  return files;
}

function lsof(args) {
  return macFiles(inspect("/usr/sbin/lsof", ["-nP", "-F0pfin", ...args]));
}

export function macClient(record, name) {
  const client = macProcess(record, name, inspect("/bin/ps", ["-xww", "-U", String(process.getuid()),
    "-o", "pid=,ppid=,tty=,ucomm="]));
  if (!client || !isAbsolute(client.configDir ?? "")) return;
  const files = lsof(["-p", String(client.pid)]).filter(f => f.pid === client.pid);
  if (!files.some(f => f.fd === "0" && f.path === client.tty)) return;
  const cwd = files.find(f => f.fd === "cwd")?.path;
  if (!cwd || !isAbsolute(cwd)) return;
  if (name !== "codex") return {...client, cwd};
  const binaries = files.filter(f => f.fd === "txt" && f.path && basename(f.path) === name);
  if (binaries.length !== 1) return;
  const [{path:exe, inode}] = binaries;
  if (!isAbsolute(exe) || String(statSync(exe, {bigint:true}).ino) !== inode) return;
  return {...client, cwd, exe, inode, files:files.filter(f => /^\d+$/.test(f.fd) && f.path)};
}

// Darwin <sys/fcntl.h>. The lock belongs to the open file description and
// is released by close or process exit, including a killed bridge.
const O_SHLOCK = 0x10, O_EXLOCK = 0x20;
function tryLock(path, flags) {
  if (process.platform !== "darwin") throw new Error("Darwin open flags require macOS");
  try { return openSync(path, flags | constants.O_NONBLOCK | constants.O_NOFOLLOW, 0o600); }
  catch (error) {
    if (error.code !== "EAGAIN" && error.code !== "EWOULDBLOCK") throw error;
  }
}

export function macLockBusy(path, shared = false) {
  const fd = tryLock(path, shared ? O_SHLOCK : O_EXLOCK | constants.O_CREAT | constants.O_RDWR);
  if (fd === undefined) return true;
  closeSync(fd);
  return false;
}

export async function macLock(path, deadline, signal) {
  for (;;) {
    signal?.throwIfAborted();
    const fd = tryLock(path, O_EXLOCK | constants.O_CREAT | constants.O_RDWR);
    if (fd !== undefined) {
      let held = true;
      return () => {
        if (held) closeSync(fd);
        held = false;
      };
    }
    const left = deadline - performance.now();
    if (left <= 0) return;
    await delay(Math.min(25, left), undefined, {signal});
  }
}

export function soleWriter(file, owners) {
  if (!file.inode || !Number.isSafeInteger(file.pid) || file.pid <= 0) return false;
  const matches = owners.filter(f => f.path === file.path || f.inode === file.inode);
  return matches.length === 1 && matches[0].pid === file.pid && matches[0].fd === file.fd &&
    matches[0].path === file.path && matches[0].inode === file.inode;
}

// Darwin lsof cannot reliably report flock ownership. A conflicting shared
// open proves exclusivity; require exactly one holder of the same inode too.
export function macDescriptors(files, isWriter) {
  const descriptors = new Map();
  const locks = [];
  for (const file of files) {
    if (!isWriter(file.path)) descriptors.set(file.path, file.fd);
    else if (macLockBusy(file.path, true)) locks.push(file);
  }
  if (locks.length) {
    const owners = lsof(["--", ...locks.map(f => f.path)]);
    for (const file of locks) {
      if (!soleWriter(file, owners) || String(statSync(file.path, {bigint:true}).ino) !== file.inode ||
          !macLockBusy(file.path, true)) throw new Error("Cannot verify the exclusive Codex writer");
      descriptors.set(file.path, file.fd);
    }
  }
  return descriptors;
}
