import {chmodSync, copyFileSync, existsSync, lstatSync, mkdirSync, readFileSync, readlinkSync,
  renameSync, statSync, symlinkSync} from "node:fs";
import {basename, join, resolve} from "node:path";
import {homedir} from "node:os";
import {randomUUID} from "node:crypto";
import {spawnSync} from "node:child_process";
import {commands, checkFiles, files} from "./distribution.mjs";

const [action, ...args] = process.argv.slice(2);
const prefix = resolve(args[0] ?? join(homedir(),"bin"));
const root = join(prefix,".sagent");

function install() {
  for (const dir of ["bin","core"]) mkdirSync(join(root,dir),{recursive:true,mode:0o700});
  for (const path of files) {
    const target = join(root,path);
    if (resolve(path) === target) continue;
    const tmp = target+"."+randomUUID();
    const publicPath = join(prefix,basename(path));
    const executable = path.startsWith("bin/") && commands.includes(basename(path));
    const mode = executable && existsSync(publicPath) ? statSync(publicPath).mode & 0o777 : executable ? 0o700 : 0o600;
    copyFileSync(path,tmp);
    chmodSync(tmp,mode);
    renameSync(tmp,target);
  }
  for (const name of commands) {
    const target = join(prefix,name);
    const link = join(".sagent","bin",name);
    if (lstatSync(target,{throwIfNoEntry:false})?.isSymbolicLink() && readlinkSync(target)===link) continue;
    const tmp=target+"."+randomUUID();
    symlinkSync(link,tmp);
    renameSync(tmp,target);
  }
  console.log("Installed sagent in",prefix);
}

checkFiles();
if (action==="install") install();
else if (action==="diff") {
  for (const path of files) {
    const target=join(root,path);
    if (!existsSync(target) || !readFileSync(path).equals(readFileSync(target))) {
      console.log(path);
      process.exitCode=1;
    }
  }
} else if (action==="deploy") {
  if (!args.length) throw new Error("Specify HOSTS");
  const pack=spawnSync("tar",["-czf","-","distribution.mjs","install.mjs",...files],
    {env:{...process.env,COPYFILE_DISABLE:"1"},stdio:["ignore","pipe","inherit"]});
  if (pack.error || pack.status!==0) throw new Error("Cannot package commands");
  for (const host of args) {
    if (!/^[\w@][\w@.-]*$/.test(host)) throw new Error("Invalid host");
    const result=spawnSync("ssh",[host,'set -e; umask 077; mkdir -p ~/bin/.sagent; cd ~/bin/.sagent; tar -xzf -; node install.mjs install'],
      {input:pack.stdout,stdio:["pipe","inherit","inherit"],timeout:120000});
    if (result.error || result.status!==0) throw new Error("Installation failed on "+host);
  }
} else throw new Error("Expected install, deploy or diff");
