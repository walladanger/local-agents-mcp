import assert from "node:assert/strict";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import test from "node:test";

import { assertAllowedDirectory, isInside, logDirectoryCandidates, resolveLogDirectory } from "../src/paths.js";

test("allowlist accepts a child directory and rejects a sibling", () => {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), "allow-"));
  const child = path.join(root, "repo");
  const sibling = fs.mkdtempSync(path.join(os.tmpdir(), "other-"));
  fs.mkdirSync(child);
  assert.equal(assertAllowedDirectory(child, [root]), path.resolve(child));
  assert.throws(() => assertAllowedDirectory(sibling, [root]), /outside the allowlist/);
  assert.throws(() => assertAllowedDirectory(child, []), /No working directories are allowed/);
});

test("isInside does not treat a prefix-lookalike name as a child", () => {
  const root = path.resolve("/tmp/project");
  assert.equal(isInside(root, path.resolve("/tmp/project")), true);
  assert.equal(isInside(root, path.resolve("/tmp/project/src")), true);
  assert.equal(isInside(root, path.resolve("/tmp/project-evil")), false);
  assert.equal(isInside(root, path.resolve("/tmp/project/../etc")), false);
});

test("log directory candidates use the Windows default only on Windows", () => {
  const linux = logDirectoryCandidates(undefined, "linux", {}, "/home/dev");
  assert.equal(linux.some((item) => item.startsWith("D:")), false);
  const windows = logDirectoryCandidates(undefined, "win32", { LOCALAPPDATA: "C:\\Users\\dev\\AppData\\Local" }, "C:\\Users\\dev");
  assert.equal(windows[0], "D:\\DEBUGGING LOGS");
  assert.equal(windows[1], path.join("C:\\Users\\dev\\AppData\\Local", "local-agents-mcp", "logs"));
});

test("log directory falls back when the preferred path cannot be created", () => {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), "logs-"));
  const blocker = path.join(root, "not-a-directory");
  fs.writeFileSync(blocker, "file");
  const fallback = path.join(root, "fallback");
  const chosen = resolveLogDirectory([path.join(blocker, "child"), fallback]);
  assert.equal(chosen, fallback);
  assert.equal(fs.existsSync(fallback), true);
});
