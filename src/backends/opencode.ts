import fs from "node:fs";

import { BackendError } from "../errors.js";
import { fetchHttp, type HttpRequester } from "../http.js";
import { assertAllowedDirectory } from "../paths.js";
import { parseJsonBody } from "../text.js";

export type OpenCodeApi = "current" | "legacy";

export interface OpenCodeOptions {
  enabled: boolean;
  baseUrl: string;
  fallbackBaseUrls: string[];
  api: "auto" | OpenCodeApi;
  username: string;
  password?: string;
  passwordFile?: string;
  timeoutMs: number;
  directoryAllowlist: readonly string[];
  env?: NodeJS.ProcessEnv;
  http?: HttpRequester;
}

interface ResolvedServer {
  baseUrl: string;
  api: OpenCodeApi;
}

export class OpenCodeClient {
  private readonly http: HttpRequester;
  private resolved: ResolvedServer | undefined;
  private timeoutMs: number;

  constructor(private readonly options: OpenCodeOptions) {
    this.http = options.http ?? fetchHttp;
    this.timeoutMs = options.timeoutMs;
  }

  async status(): Promise<Record<string, unknown>> {
    this.assertEnabled();
    const server = await this.resolve();
    return { running: true, baseUrl: server.baseUrl, api: server.api };
  }

  async listSessions(input: { directory?: string; limit?: number }): Promise<unknown> {
    this.assertEnabled();
    const directory = input.directory ? this.allow(input.directory) : undefined;
    const server = await this.resolve();
    const query = new URLSearchParams();
    if (input.limit) query.set("limit", String(input.limit));
    if (directory) query.set("directory", directory);
    const pathname = server.api === "current" ? "/api/session" : "/session";
    const body = await this.request(server, "GET", `${pathname}${suffix(query)}`);
    return { baseUrl: server.baseUrl, api: server.api, sessions: normalizeSessions(body) };
  }

  async prompt(input: { sessionId?: string; directory?: string; text: string; title?: string }): Promise<unknown> {
    this.assertEnabled();
    const directory = input.directory ? this.allow(input.directory) : undefined;
    const server = await this.resolve();
    let sessionId = input.sessionId?.trim();
    let created = false;
    if (!sessionId) {
      const createdSession = await this.create(server, directory, input.title ?? input.text);
      sessionId = createdSession.id;
      created = true;
    }
    const response =
      server.api === "current"
        ? await this.request(server, "POST", `/api/session/${encodeURIComponent(sessionId)}/prompt`, {
            prompt: { text: input.text },
          })
        : await this.request(
            server,
            "POST",
            `/session/${encodeURIComponent(sessionId)}/prompt_async${directoryQuery(directory, "legacy")}`,
            { parts: [{ type: "text", text: input.text }] },
          );
    return {
      baseUrl: server.baseUrl,
      api: server.api,
      sessionId,
      created,
      queued: true,
      note: "The prompt is queued. Read the reply with opencode_get_messages. Stop the run with opencode_abort.",
      response,
    };
  }

  async getMessages(input: { sessionId: string; limit?: number }): Promise<unknown> {
    this.assertEnabled();
    const server = await this.resolve();
    const query = new URLSearchParams();
    if (input.limit) query.set("limit", String(input.limit));
    const pathname =
      server.api === "current"
        ? `/api/session/${encodeURIComponent(input.sessionId)}/message`
        : `/session/${encodeURIComponent(input.sessionId)}/message`;
    const body = await this.request(server, "GET", `${pathname}${suffix(query)}`);
    return { baseUrl: server.baseUrl, api: server.api, sessionId: input.sessionId, messages: normalizeMessages(body) };
  }

  async abort(sessionId: string): Promise<unknown> {
    this.assertEnabled();
    const server = await this.resolve();
    const pathname =
      server.api === "current"
        ? `/api/session/${encodeURIComponent(sessionId)}/interrupt`
        : `/session/${encodeURIComponent(sessionId)}/abort`;
    const body = await this.request(server, "POST", pathname, {});
    return {
      baseUrl: server.baseUrl,
      api: server.api,
      sessionId,
      aborted: true,
      endpoint: pathname,
      response: body,
    };
  }

  private allow(directory: string): string {
    try {
      return assertAllowedDirectory(directory, this.options.directoryAllowlist);
    } catch (error) {
      throw new BackendError(error instanceof Error ? error.message : String(error));
    }
  }

  private async create(server: ResolvedServer, directory: string | undefined, title: string): Promise<{ id: string }> {
    const shortTitle = title.replace(/\s+/g, " ").trim().slice(0, 80) || "local-agents-mcp";
    if (server.api === "current") {
      const payload: Record<string, unknown> = { title: shortTitle };
      if (directory) payload.location = { directory };
      const body = await this.request(server, "POST", "/api/session", payload);
      const id = sessionIdOf(body);
      if (!id) throw new BackendError(`OpenCode created a session but the response had no id. ${JSON.stringify(body).slice(0, 400)}`);
      return { id };
    }
    const body = await this.request(server, "POST", `/session${directoryQuery(directory, "legacy")}`, { title: shortTitle });
    const id = sessionIdOf(body);
    if (!id) throw new BackendError(`OpenCode created a session but the response had no id. ${JSON.stringify(body).slice(0, 400)}`);
    return { id };
  }

  private assertEnabled(): void {
    if (!this.options.enabled) {
      throw new BackendError("The OpenCode backend is disabled in config (backends.opencode.enabled is false).");
    }
  }

  private async resolve(): Promise<ResolvedServer> {
    if (this.resolved) return this.resolved;
    const bases = unique([this.options.baseUrl, ...this.options.fallbackBaseUrls].map((url) => url.replace(/\/$/, "")));
    let lastUnavailable: BackendError | undefined;
    const previousTimeout = this.timeoutMs;
    this.timeoutMs = Math.min(previousTimeout, 5_000);
    try {
    for (const baseUrl of bases) {
      try {
        const api = await this.detect(baseUrl);
        this.resolved = { baseUrl, api };
        return this.resolved;
      } catch (error) {
        if (error instanceof BackendError && error.unavailable) {
          lastUnavailable = error;
          continue;
        }
        throw error;
      }
    }
    throw new BackendError(
      `OpenCode is not running. Tried ${bases.join(", ")}. Start OpenCode (\`opencode serve\` on port 4096, or the desktop service — on Windows that is often http://127.0.0.1:28894; check with \`opencode service status\`) and set backends.opencode.baseUrl if it uses another port. ${lastUnavailable?.message ?? ""}`.trim(),
      { unavailable: true },
    );
    } finally {
      this.timeoutMs = previousTimeout;
    }
  }

  private async detect(baseUrl: string): Promise<OpenCodeApi> {
    if (this.options.api !== "auto") {
      await this.probe(baseUrl);
      return this.options.api;
    }
    const info = await this.raw(baseUrl, "GET", "/api/info");
    if (info.status === 200 || info.status === 401) return "current";
    const health = await this.raw(baseUrl, "GET", "/global/health");
    if (health.status === 200 || health.status === 401) return "legacy";
    const legacySession = await this.raw(baseUrl, "GET", "/session");
    if (legacySession.status === 200 || legacySession.status === 401) return "legacy";
    if (info.status === 0 && health.status === 0 && legacySession.status === 0) {
      throw new BackendError(`OpenCode is not running at ${baseUrl}.`, { unavailable: true });
    }
    throw new BackendError(
      `OpenCode answered at ${baseUrl}, but neither the current /api/info route nor the legacy /session route is available (HTTP ${info.status} and ${legacySession.status}). Set backends.opencode.api to "current" or "legacy" if you know which server this is.`,
    );
  }

  private async probe(baseUrl: string): Promise<void> {
    const result = await this.raw(baseUrl, "GET", this.options.api === "legacy" ? "/session" : "/api/info");
    if (result.status === 0) throw new BackendError(`OpenCode is not running at ${baseUrl}.`, { unavailable: true });
  }

  private async request(server: ResolvedServer, method: string, pathname: string, payload?: unknown): Promise<unknown> {
    const result = await this.raw(server.baseUrl, method, pathname, payload);
    if (result.status === 0) {
      this.resolved = undefined;
      throw new BackendError(`OpenCode stopped accepting connections at ${server.baseUrl}.`, { unavailable: true });
    }
    if (result.status === 401) {
      throw new BackendError(
        `OpenCode refused the credentials (HTTP 401) at ${server.baseUrl}. Set backends.opencode.password or passwordFile to the server password (OPENCODE_SERVER_PASSWORD / OPENCODE_PASSWORD). The username defaults to opencode.`,
      );
    }
    if (result.status < 200 || result.status >= 300) {
      throw new BackendError(`OpenCode returned HTTP ${result.status} for ${method} ${pathname}. ${result.body.slice(0, 500)}`);
    }
    return parseJsonBody(result.body);
  }

  private async raw(
    baseUrl: string,
    method: string,
    pathname: string,
    payload?: unknown,
  ): Promise<{ status: number; body: string }> {
    const headers: Record<string, string> = {};
    const password = this.password();
    if (password) {
      headers.authorization = `Basic ${Buffer.from(`${this.options.username}:${password}`).toString("base64")}`;
    }
    if (payload !== undefined) headers["content-type"] = "application/json";
    try {
      const result = await this.http({
        url: `${baseUrl}${pathname}`,
        method,
        headers,
        body: payload === undefined ? undefined : JSON.stringify(payload),
        timeoutMs: this.timeoutMs,
      });
      return { status: result.status, body: result.body };
    } catch (error) {
      if (error instanceof BackendError && error.unavailable) return { status: 0, body: error.message };
      throw error;
    }
  }

  private password(): string | undefined {
    if (this.options.password && this.options.password.length > 0) return this.options.password;
    const fromEnv = this.options.env?.OPENCODE_PASSWORD || this.options.env?.OPENCODE_SERVER_PASSWORD;
    if (fromEnv && fromEnv.length > 0) return fromEnv;
    if (!this.options.passwordFile) return undefined;
    try {
      const value = fs.readFileSync(this.options.passwordFile, "utf8").trim();
      return value || undefined;
    } catch (error) {
      throw new BackendError(
        `Could not read OpenCode password file ${this.options.passwordFile}: ${error instanceof Error ? error.message : String(error)}`,
      );
    }
  }
}

function directoryQuery(directory: string | undefined, api: OpenCodeApi): string {
  if (!directory || api !== "legacy") return "";
  return `?${new URLSearchParams({ directory }).toString()}`;
}

function suffix(query: URLSearchParams): string {
  const text = query.toString();
  return text ? `?${text}` : "";
}

function unique(values: string[]): string[] {
  return [...new Set(values)];
}

function sessionIdOf(body: unknown): string | undefined {
  const record = asRecord(unwrap(body));
  const id = record.id;
  return typeof id === "string" ? id : undefined;
}

export function normalizeSessions(body: unknown): Array<Record<string, unknown>> {
  const list = asList(body);
  return list.map((item) => {
    const record = asRecord(unwrap(item));
    const location = asRecord(record.location);
    return {
      id: record.id,
      title: record.title,
      directory: record.directory ?? location.directory,
      updated: record.time ?? record.updated ?? record.updatedAt,
      parentId: record.parentID ?? record.parentId,
    };
  });
}

export function normalizeMessages(body: unknown): Array<Record<string, unknown>> {
  return asList(body).map((item) => {
    const record = asRecord(item);
    const info = asRecord(record.info);
    const role = record.role ?? info.role ?? record.type;
    const parts = Array.isArray(record.parts) ? record.parts : Array.isArray(info.parts) ? info.parts : undefined;
    const text = textFrom(record, parts);
    return {
      id: record.id ?? info.id,
      role,
      text,
    };
  });
}

function textFrom(record: Record<string, unknown>, parts: unknown[] | undefined): string {
  if (typeof record.text === "string") return record.text;
  const content = record.content;
  if (typeof content === "string") return content;
  if (!parts) {
    const prompt = asRecord(record.prompt);
    if (typeof prompt.text === "string") return prompt.text;
    return "";
  }
  const chunks: string[] = [];
  for (const part of parts) {
    const item = asRecord(part);
    if (typeof item.text === "string" && (item.type === undefined || item.type === "text")) chunks.push(item.text);
    else if (typeof item.content === "string") chunks.push(item.content);
  }
  return chunks.join("\n");
}

function asList(body: unknown): unknown[] {
  if (Array.isArray(body)) return body;
  const record = asRecord(body);
  if (Array.isArray(record.data)) return record.data;
  if (Array.isArray(record.sessions)) return record.sessions;
  if (Array.isArray(record.messages)) return record.messages;
  return body === null || body === undefined ? [] : [body];
}

function unwrap(value: unknown): unknown {
  const record = asRecord(value);
  if (record.data && typeof record.data === "object" && !Array.isArray(record.data)) return record.data;
  if (record.info && typeof record.info === "object") return record.info;
  return value;
}

function asRecord(value: unknown): Record<string, unknown> {
  return value && typeof value === "object" && !Array.isArray(value) ? (value as Record<string, unknown>) : {};
}
