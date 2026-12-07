import { spawn } from "node:child_process";
import fs from "node:fs";
import path from "node:path";
import { randomUUID } from "node:crypto";

import { BackendError, requireConfirm } from "../errors.js";
import { fetchHttp, type HttpRequester } from "../http.js";
import { assertAllowedDirectory } from "../paths.js";

export type CodexSandbox = "read-only" | "workspace-write" | "danger-full-access";
export type CodexApproval = "never" | "on-request";
export type CodexRunStatus = "running" | "completed" | "failed" | "cancelled" | "timed_out";

export interface CodexRunRecord {
  id: string;
  status: CodexRunStatus;
  cwd: string;
  sandbox: CodexSandbox;
  approval: CodexApproval;
  startedAt: string;
  finishedAt?: string;
  exitCode: number | null;
  threadId?: string;
  message?: string;
  error?: string;
  outputTail: string;
  pid?: number;
}

export interface SpawnedCommand {
  pid: number;
  kill(): void;
  readonly result: Promise<{ code: number | null }>;
}

export type SpawnCommand = (
  command: string,
  args: string[],
  options: {
    cwd: string;
    input: string;
    onStdout: (chunk: string) => void;
    onStderr: (chunk: string) => void;
  },
) => SpawnedCommand;

export interface CodexOptions {
  enabled: boolean;
  command: string;
  defaultSandbox: CodexSandbox;
  defaultApproval: CodexApproval;
  skipGitRepoCheck: boolean;
  desktopHealthUrl?: string;
  timeoutMs: number;
  maxConcurrent: number;
  directoryAllowlist: readonly string[];
  stateDir: string;
  spawnCommand?: SpawnCommand;
  http?: HttpRequester;
}

const TAIL_LIMIT = 64_000;

export class CodexRuns {
  private readonly runs = new Map<string, CodexRunRecord>();
  private readonly children = new Map<string, SpawnedCommand>();
  private readonly spawnCommand: SpawnCommand;
  private readonly http: HttpRequester;

  constructor(private readonly options: CodexOptions) {
    this.spawnCommand = options.spawnCommand ?? nodeSpawn;
    this.http = options.http ?? fetchHttp;
    fs.mkdirSync(options.stateDir, { recursive: true });
    this.loadFinished();
  }

  async status(): Promise<Record<string, unknown>> {
    this.assertEnabled();
    const version = await this.version();
    const desktop = await this.desktopStatus();
    return {
      running: true,
      command: this.options.command,
      version,
      defaultSandbox: this.options.defaultSandbox,
      defaultApproval: this.options.defaultApproval,
      activeRuns: [...this.runs.values()].filter((run) => run.status === "running").length,
      desktop,
    };
  }

  async desktopStatus(): Promise<Record<string, unknown>> {
    this.assertEnabled();
    if (!this.options.desktopHealthUrl) {
      return {
        configured: false,
        usableForTasks: false,
        note: "The Codex desktop app speaks an experimental app-server WebSocket, not a stable task API, and its port is chosen at launch. codex_run uses the Codex CLI (`codex exec`). Set backends.codex.desktopHealthUrl to http://127.0.0.1:<port>/readyz only if you want a health probe.",
      };
    }
    try {
      const result = await this.http({ url: this.options.desktopHealthUrl, method: "GET", timeoutMs: 5_000 });
      return {
        configured: true,
        usableForTasks: false,
        url: this.options.desktopHealthUrl,
        httpStatus: result.status,
        reachable: result.status >= 200 && result.status < 300,
        note: "Reachability is only a health probe. Tasks still run through `codex exec`.",
      };
    } catch (error) {
      return {
        configured: true,
        usableForTasks: false,
        url: this.options.desktopHealthUrl,
        reachable: false,
        error: error instanceof Error ? error.message : String(error),
      };
    }
  }

  start(input: {
    prompt: string;
    cwd: string;
    sandbox?: CodexSandbox;
    approval?: CodexApproval;
    confirm?: boolean;
  }): CodexRunRecord {
    this.assertEnabled();
    const running = [...this.runs.values()].filter((run) => run.status === "running").length;
    if (running >= this.options.maxConcurrent) {
      throw new BackendError(
        `Codex already has ${running} run(s) in progress (max ${this.options.maxConcurrent}). Wait, or call codex_cancel.`,
      );
    }
    const sandbox = input.sandbox ?? this.options.defaultSandbox;
    const approval = input.approval ?? this.options.defaultApproval;
    if (sandbox === "danger-full-access") {
      requireConfirm(input.confirm, "Codex sandbox danger-full-access");
    }
    let cwd: string;
    try {
      cwd = assertAllowedDirectory(input.cwd, this.options.directoryAllowlist);
    } catch (error) {
      throw new BackendError(error instanceof Error ? error.message : String(error));
    }
    const id = randomUUID();
    const messageFile = path.join(this.options.stateDir, `${id}.last.txt`);
    const args = ["exec", "--json", "--color", "never", "--sandbox", sandbox, "--ask-for-approval", approval];
    if (this.options.skipGitRepoCheck) args.push("--skip-git-repo-check");
    args.push("--output-last-message", messageFile, "-C", cwd, "-");
    const run: CodexRunRecord = {
      id,
      status: "running",
      cwd,
      sandbox,
      approval,
      startedAt: new Date().toISOString(),
      exitCode: null,
      outputTail: "",
    };
    this.runs.set(id, run);
    let stdoutBuffer = "";
    let child: SpawnedCommand;
    try {
      child = this.spawnCommand(this.options.command, args, {
        cwd,
        input: input.prompt,
        onStdout: (chunk) => {
          stdoutBuffer += chunk;
          run.outputTail = tail(run.outputTail + chunk);
          absorbJsonl(run, chunk);
        },
        onStderr: (chunk) => {
          run.outputTail = tail(run.outputTail + chunk);
        },
      });
    } catch (error) {
      run.status = "failed";
      run.finishedAt = new Date().toISOString();
      run.error = spawnFailureMessage(this.options.command, error);
      this.persist(run);
      throw new BackendError(run.error);
    }
    run.pid = child.pid;
    this.children.set(id, child);
    this.persist(run);
    const timer = setTimeout(() => {
      if (run.status !== "running") return;
      child.kill();
      run.status = "timed_out";
      run.finishedAt = new Date().toISOString();
      run.error = `Codex exceeded the timeout of ${this.options.timeoutMs}ms and was stopped.`;
      this.persist(run);
    }, this.options.timeoutMs);
    timer.unref?.();
    void child.result.then(
      (exit) => {
        clearTimeout(timer);
        if (run.status === "cancelled" || run.status === "timed_out") return;
        const fileMessage = readIfExists(messageFile);
        if (fileMessage) run.message = fileMessage;
        else if (!run.message) run.message = messageFromBuffer(stdoutBuffer);
        run.exitCode = exit.code;
        run.status = exit.code === 0 ? "completed" : "failed";
        run.finishedAt = new Date().toISOString();
        if (run.status === "failed" && !run.error) run.error = `codex exec exited with code ${exit.code ?? "null"}.`;
        this.children.delete(id);
        this.persist(run);
      },
      (error: unknown) => {
        clearTimeout(timer);
        if (run.status === "cancelled" || run.status === "timed_out") return;
        run.status = "failed";
        run.finishedAt = new Date().toISOString();
        run.error = spawnFailureMessage(this.options.command, error);
        this.children.delete(id);
        this.persist(run);
      },
    );
    return publicRun(run);
  }

  get(id: string): CodexRunRecord {
    this.assertEnabled();
    const run = this.runs.get(id);
    if (!run) throw new BackendError(`No Codex run with id ${id}.`);
    return publicRun(run);
  }

  result(id: string): CodexRunRecord {
    const run = this.get(id);
    if (run.status === "running") {
      return {
        ...run,
        message: run.message,
        error: run.error ?? "The run is still going. Call codex_status, then codex_result when status is completed or failed.",
      };
    }
    return run;
  }

  cancel(id: string): CodexRunRecord {
    this.assertEnabled();
    const run = this.runs.get(id);
    if (!run) throw new BackendError(`No Codex run with id ${id}.`);
    if (run.status === "running") {
      this.children.get(id)?.kill();
      run.status = "cancelled";
      run.finishedAt = new Date().toISOString();
      run.error = "Cancelled by codex_cancel.";
      this.children.delete(id);
      this.persist(run);
    }
    return publicRun(run);
  }

  private async version(): Promise<string> {
    const collected: string[] = [];
    let child: SpawnedCommand;
    try {
      child = this.spawnCommand(this.options.command, ["--version"], {
        cwd: process.cwd(),
        input: "",
        onStdout: (chunk) => collected.push(chunk),
        onStderr: (chunk) => collected.push(chunk),
      });
    } catch (error) {
      throw new BackendError(spawnFailureMessage(this.options.command, error), { unavailable: true, cause: error });
    }
    let timer: ReturnType<typeof setTimeout> | undefined;
    const exit = await Promise.race([
      child.result.finally(() => {
        if (timer) clearTimeout(timer);
      }),
      new Promise<{ code: number | null }>((resolve) => {
        timer = setTimeout(() => {
          child.kill();
          resolve({ code: null });
        }, 10_000);
      }),
    ]);
    const output = collected.join("").trim();
    if (exit.code !== 0 && !output) {
      throw new BackendError(
        `\`${this.options.command} --version\` exited with code ${exit.code ?? "null"}. Install the official Codex CLI or set backends.codex.command.`,
        { unavailable: true },
      );
    }
    return output || `(exited ${exit.code ?? "null"} with no output)`;
  }

  private assertEnabled(): void {
    if (!this.options.enabled) {
      throw new BackendError("The Codex backend is disabled in config (backends.codex.enabled is false).");
    }
  }

  private persist(run: CodexRunRecord): void {
    const file = path.join(this.options.stateDir, `${run.id}.json`);
    fs.writeFileSync(file, JSON.stringify(publicRun(run)), "utf8");
  }

  private loadFinished(): void {
    let names: string[] = [];
    try {
      names = fs.readdirSync(this.options.stateDir);
    } catch {
      return;
    }
    for (const name of names) {
      if (!name.endsWith(".json")) continue;
      try {
        const parsed = JSON.parse(fs.readFileSync(path.join(this.options.stateDir, name), "utf8")) as CodexRunRecord;
        if (!parsed?.id) continue;
        if (parsed.status === "running") {
          parsed.status = "failed";
          parsed.error = "The MCP server restarted while this run was in progress. Its process was not resumed.";
          parsed.finishedAt ??= new Date().toISOString();
        }
        this.runs.set(parsed.id, { ...parsed, outputTail: parsed.outputTail ?? "" });
      } catch {
        // A torn write from a crash is ignored. The next run creates a new file.
      }
    }
  }
}

export function nodeSpawn(
  command: string,
  args: string[],
  options: { cwd: string; input: string; onStdout: (chunk: string) => void; onStderr: (chunk: string) => void },
): SpawnedCommand {
  const child = spawn(command, args, {
    cwd: options.cwd,
    windowsHide: true,
    shell: false,
    stdio: ["pipe", "pipe", "pipe"],
  });
  let settled = false;
  let rejectResult: (error: Error) => void = () => undefined;
  let resolveResult: (value: { code: number | null }) => void = () => undefined;
  const result = new Promise<{ code: number | null }>((resolve, reject) => {
    resolveResult = resolve;
    rejectResult = reject;
  });
  child.stdout.setEncoding("utf8");
  child.stderr.setEncoding("utf8");
  child.stdout.on("data", (chunk: string) => options.onStdout(chunk));
  child.stderr.on("data", (chunk: string) => options.onStderr(chunk));
  child.on("error", (error) => {
    if (settled) return;
    settled = true;
    rejectResult(error);
  });
  child.on("close", (code) => {
    if (settled) return;
    settled = true;
    resolveResult({ code });
  });
  if (options.input) child.stdin.end(options.input);
  else child.stdin.end();
  return {
    pid: child.pid ?? 0,
    kill() {
      if (process.platform === "win32" && child.pid) {
        spawn("taskkill", ["/PID", String(child.pid), "/T", "/F"], { windowsHide: true, stdio: "ignore" });
        return;
      }
      child.kill("SIGTERM");
    },
    result,
  };
}

function absorbJsonl(run: CodexRunRecord, chunk: string): void {
  for (const line of chunk.split(/\r?\n/)) {
    const trimmed = line.trim();
    if (!trimmed.startsWith("{")) continue;
    let event: Record<string, unknown>;
    try {
      event = JSON.parse(trimmed) as Record<string, unknown>;
    } catch {
      continue;
    }
    const thread = stringField(event, "thread_id") ?? stringField(event, "threadId") ?? nestedId(event.thread);
    if (thread) run.threadId = thread;
    const item = event.item && typeof event.item === "object" ? (event.item as Record<string, unknown>) : undefined;
    const type = String(item?.type ?? event.type ?? "");
    const text = stringField(item ?? {}, "text") ?? stringField(event, "text");
    if (text && /agent_message|assistant|message/.test(type)) run.message = text;
    if (event.type === "error") {
      const message = stringField(event, "message");
      if (message) run.error = message;
    }
    if (event.type === "turn.failed") {
      const message = stringField(event, "message") ?? stringField(asRecord(event.error), "message");
      if (message) run.error = message;
    }
  }
}

function messageFromBuffer(buffer: string): string | undefined {
  const lines = buffer.split(/\r?\n/).map((line) => line.trim()).filter(Boolean);
  for (let index = lines.length - 1; index >= 0; index -= 1) {
    const line = lines[index];
    if (!line || !line.startsWith("{")) continue;
    try {
      const event = JSON.parse(line) as Record<string, unknown>;
      const item = asRecord(event.item);
      const text = stringField(item, "text") ?? stringField(event, "text");
      const type = String(item.type ?? event.type ?? "");
      if (text && /agent_message|assistant|message/.test(type)) return text;
    } catch {
      // The last non-JSON line is a plain-text final message when --json was not honored.
    }
  }
  const plain = lines.filter((line) => !line.startsWith("{")).join("\n").trim();
  return plain || undefined;
}

function publicRun(run: CodexRunRecord): CodexRunRecord {
  return { ...run, outputTail: run.outputTail.slice(-8_000) };
}

function tail(value: string): string {
  return value.length <= TAIL_LIMIT ? value : value.slice(value.length - TAIL_LIMIT);
}

function readIfExists(file: string): string | undefined {
  try {
    const text = fs.readFileSync(file, "utf8").trim();
    return text || undefined;
  } catch {
    return undefined;
  }
}

function spawnFailureMessage(command: string, error: unknown): string {
  const code = error && typeof error === "object" && "code" in error ? String((error as { code: unknown }).code) : "";
  if (code === "ENOENT") {
    return `Codex CLI was not found (command: ${command}). Install the official Codex CLI and put it on PATH, or set backends.codex.command to the full path of codex.exe.`;
  }
  return error instanceof Error ? error.message : String(error);
}

function stringField(record: Record<string, unknown> | undefined, key: string): string | undefined {
  const value = record?.[key];
  return typeof value === "string" && value.length > 0 ? value : undefined;
}

function nestedId(value: unknown): string | undefined {
  const record = asRecord(value);
  return stringField(record, "id") ?? stringField(record, "thread_id");
}

function asRecord(value: unknown): Record<string, unknown> {
  return value && typeof value === "object" ? (value as Record<string, unknown>) : {};
}
