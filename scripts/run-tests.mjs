import { readdir } from "node:fs/promises";
import { spawn } from "node:child_process";
import { fileURLToPath } from "node:url";

const directory = new URL("../.tmp/test/", import.meta.url);
const sources = new URL("../test/", import.meta.url);
const files = (await readdir(sources))
  .filter(name => name.endsWith(".test.ts"))
  .map(name => name.replace(/\.ts$/, ".js"))
  .sort();
if (files.length === 0) throw new Error("No TypeScript test sources found under test/.");
const runner = spawn(process.execPath, [
  "--enable-source-maps", "--test", ...process.argv.slice(2),
  ...files.map(name => fileURLToPath(new URL(name, directory))),
], { cwd: fileURLToPath(new URL("../", import.meta.url)), stdio: "inherit" });
runner.on("error", error => { console.error(error); process.exitCode = 1; });
runner.on("exit", (code, signal) => {
  if (signal) process.kill(process.pid, signal);
  else process.exitCode = code ?? 1;
});
