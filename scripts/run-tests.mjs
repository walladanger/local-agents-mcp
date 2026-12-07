import { readdirSync } from "node:fs";
import { spawnSync } from "node:child_process";
import path from "node:path";

const files = readdirSync("test")
  .filter((name) => name.endsWith(".test.ts"))
  .map((name) => path.join("test", name));

if (files.length === 0) {
  console.error("No test files found in test/");
  process.exit(1);
}

const result = spawnSync("tsx", ["--test", ...files], {
  stdio: "inherit",
  shell: process.platform === "win32",
});

if (result.error) {
  console.error(result.error.message);
  process.exit(1);
}

process.exit(result.status ?? 1);
