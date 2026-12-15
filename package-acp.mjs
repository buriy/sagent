import {execFileSync} from "node:child_process";
import {createHash} from "node:crypto";
import {files, checkFiles} from "./distribution.mjs";
import {mkdirSync,readFileSync,writeFileSync} from "node:fs";
import {join,resolve} from "node:path";

const {version} = JSON.parse(readFileSync("core/package.json"));
const out = resolve(process.argv[2]);
mkdirSync(out,{recursive:true});
const name = "sagent-"+version+".tar.gz";
const file = join(out,name);
const archive = process.argv[3] || name;
if (archive !== name) {
  const url = new URL(archive);
  if (url.protocol !== "https:" || url.username || url.password || url.search || url.hash)
    throw new Error("Specify an HTTPS archive URL without credentials, query or fragment");
}
checkFiles();
const options = process.platform === "darwin"
  ? ["--uid","0","--gid","0","--uname","root","--gname","wheel","--no-mac-metadata"]
  : ["--mtime=@0","--owner=0","--group=0","--mode=u+rwX,go+rX,go-w"];
execFileSync("tar",["-czf",file,...options,...files],{env:{...process.env,COPYFILE_DISABLE:"1"}});
const binary = {
  archive,
  sha256:createHash("sha256").update(readFileSync(file)).digest("hex"),
  cmd:"./bin/sagent-acp",args:[],
};
const entry = {id:"sagent",name:"sagent",version,description:"Terminal agents via GNU Screen",
  distribution:{binary:Object.fromEntries(["linux-x86_64","linux-aarch64","darwin-x86_64","darwin-aarch64"].map(platform=>[platform,binary]))}};
writeFileSync(join(out,"sagent.json"),JSON.stringify(entry,null,2)+"\n");
writeFileSync(join(out,"sagent.sha256"),binary.sha256+"  "+name+"\n");
