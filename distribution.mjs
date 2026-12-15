import {lstatSync} from "node:fs";

export const commands = ["sagent","sagent-acp","scodex","sclaude","sgrok","srename",
  "scodex-cli","sclaude-cli","sgrok-cli"];
const modules = ["acp","activity","claude-question","cli","darwin","goals","harness","history",
  "importer","launcher","modes","profiles","question","registration","screen-state","screens",
  "sessions","turn"];
export const files = [
  "bin/package.json","core/package.json",
  ...commands.map(name=>"bin/"+name),
  ...modules.map(name=>"core/"+name+".js"),
].sort();

export function checkFiles() {
  for (const path of files) {
    const stat = lstatSync(path);
    if (!stat.isFile() || (commands.includes(path.slice(4)) && !(stat.mode & 0o100)))
      throw new Error("Invalid package file: " + path);
  }
}
