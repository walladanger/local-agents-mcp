import fs from "node:fs";
import path from "node:path";

import { redact, redactString } from "./redact.js";

export interface CallLogEntry {
  tool: string;
  args: unknown;
  ok: boolean;
  durationMs: number;
  error?: string;
  resultChars?: number;
  preview?: string;
}

export class CallLogger {
  constructor(private readonly directory: string) {
    fs.mkdirSync(directory, { recursive: true });
  }

  startup(summary: unknown): void {
    this.write("startup", { summary: redact(summary) });
  }

  call(entry: CallLogEntry): void {
    this.write("call", {
      tool: entry.tool,
      ok: entry.ok,
      durationMs: entry.durationMs,
      args: redact(entry.args),
      error: entry.error === undefined ? undefined : redactString(entry.error).slice(0, 500),
      resultChars: entry.resultChars,
      preview: entry.preview === undefined ? undefined : redactString(entry.preview).slice(0, 500),
    });
  }

  private write(event: string, fields: Record<string, unknown>): void {
    const day = new Date().toISOString().slice(0, 10);
    const file = path.join(this.directory, `calls-${day}.jsonl`);
    const line = JSON.stringify({ ts: new Date().toISOString(), event, ...fields });
    fs.appendFileSync(file, `${line}\n`, { encoding: "utf8" });
  }
}
