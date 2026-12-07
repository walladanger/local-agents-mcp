import assert from "node:assert/strict";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import test from "node:test";

import { CodexRuns, type SpawnCommand } from "../src/backends/codex.js";

test("codex exec defaults to read-only, keeps the prompt off the command line, and can be polled", async () => {
  const cwd = fs.mkdtempSync(path.join(os.tmpdir(), "codex-work-"));
  const state = fs.mkdtempSync(path.join(os.tmpdir(), "codex-state-"));
  const calls: Array<{ args: string[]; input: string }> = [];
  const spawnCommand: SpawnCommand = (_command, args, options) => {
    calls.push({ args, input: options.input });
    const messageIndex = args.indexOf("--output-last-message");
    const messageFile = args[messageIndex + 1];
    if (messageFile) fs.writeFileSync(messageFile, "shipped\n");
    options.onStdout('{"type":"thread.started","thread_id":"thr_123"}\n');
    options.onStdout('{"type":"item.completed","item":{"type":"agent_message","text":"from jsonl"}}\n');
    return { pid: 42, kill() {}, result: Promise.resolve({ code: 0 }) };
  };
  const runs = new CodexRuns({
    enabled: true,
    command: "codex",
    defaultSandbox: "read-only",
    defaultApproval: "never",
    skipGitRepoCheck: true,
    timeoutMs: 5_000,
    maxConcurrent: 2,
    directoryAllowlist: [cwd],
    stateDir: state,
    spawnCommand,
  });
  const started = runs.start({ prompt: "summarize this repo", cwd });
  assert.equal(started.status, "running");
  assert.equal(started.sandbox, "read-only");
  assert.equal(started.approval, "never");
  await new Promise((resolve) => setTimeout(resolve, 30));
  const result = runs.result(started.id);
  assert.equal(result.status, "completed");
  assert.equal(result.message, "shipped");
  assert.equal(result.threadId, "thr_123");
  const args = calls[0]?.args ?? [];
  assert.equal(args.includes("summarize this repo"), false);
  assert.equal(calls[0]?.input, "summarize this repo");
  assert.ok(args.includes("--sandbox") && args[args.indexOf("--sandbox") + 1] === "read-only");
  assert.ok(args.includes("--ask-for-approval") && args[args.indexOf("--ask-for-approval") + 1] === "never");
  assert.equal(args.includes("--dangerously-bypass-approvals-and-sandbox"), false);
  assert.equal(args.at(-1), "-");
});

test("codex refuses danger-full-access and paths outside the allowlist", () => {
  const cwd = fs.mkdtempSync(path.join(os.tmpdir(), "codex-work-"));
  const other = fs.mkdtempSync(path.join(os.tmpdir(), "codex-other-"));
  const state = fs.mkdtempSync(path.join(os.tmpdir(), "codex-state-"));
  let spawned = 0;
  const runs = new CodexRuns({
    enabled: true,
    command: "codex",
    defaultSandbox: "read-only",
    defaultApproval: "never",
    skipGitRepoCheck: true,
    timeoutMs: 5_000,
    maxConcurrent: 1,
    directoryAllowlist: [cwd],
    stateDir: state,
    spawnCommand: () => {
      spawned += 1;
      return { pid: 1, kill() {}, result: Promise.resolve({ code: 0 }) };
    },
  });
  assert.throws(() => runs.start({ prompt: "rm -rf", cwd, sandbox: "danger-full-access" }), /confirm set to true/);
  assert.throws(() => runs.start({ prompt: "look", cwd: other }), /outside the allowlist/);
  assert.equal(spawned, 0);
});
