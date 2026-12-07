import fs from "node:fs";
import path from "node:path";

import { assertSafeId, BackendError, requireConfirm } from "../errors.js";
import { fetchHttp, type HttpRequester } from "../http.js";
import { parseJsonBody } from "../text.js";

const ENDED = new Set(["completed", "failed", "interrupted", "cancelled"]);

export interface OpenBotOptions {
  enabled: boolean;
  automationDir: string;
  timeoutMs: number;
  http?: HttpRequester;
  sleep?: (ms: number) => Promise<void>;
}

interface Connection {
  baseUrl: string;
  token: string;
}

export class OpenBotClient {
  private readonly http: HttpRequester;
  private readonly sleep: (ms: number) => Promise<void>;

  constructor(private readonly options: OpenBotOptions) {
    this.http = options.http ?? fetchHttp;
    this.sleep = options.sleep ?? ((ms) => new Promise((resolve) => setTimeout(resolve, ms)));
  }

  async status(): Promise<Record<string, unknown>> {
    this.assertEnabled();
    const connection = this.readConnection();
    await this.request(connection, "GET", "/v1/agents");
    return { running: true, automationDir: this.options.automationDir, baseUrl: connection.baseUrl };
  }

  async listAgents(): Promise<unknown> {
    this.assertEnabled();
    const connection = this.readConnection();
    return { agents: await this.request(connection, "GET", "/v1/agents") };
  }

  async sendMessage(input: { agentId: string; text: string; clientMessageId?: string; waitMs?: number }): Promise<unknown> {
    this.assertEnabled();
    const agentId = assertSafeId(input.agentId, "agentId");
    const clientMessageId = input.clientMessageId?.trim() || `mcp-${Date.now()}-${Math.random().toString(36).slice(2, 10)}`;
    assertSafeId(clientMessageId, "clientMessageId");
    const connection = this.readConnection();
    const receipt = await this.request(connection, "POST", `/v1/agents/${encodeURIComponent(agentId)}/messages`, {
      text: input.text,
      clientMessageId,
    });
    const deliveries = deliveryIds(receipt);
    const waited = input.waitMs && input.waitMs > 0 ? await this.waitAll(connection, agentId, deliveries, input.waitMs) : undefined;
    return {
      agentId,
      clientMessageId,
      receipt,
      deliveries: waited,
      note: waited
        ? "waitMs elapsed or the delivery ended. If status is still queued or running, poll openbot_get_delivery."
        : "The message is queued (HTTP 202). Poll openbot_get_delivery with the delivery id from receipt.deliveries.",
    };
  }

  async getDelivery(agentId: string, deliveryId: string): Promise<unknown> {
    this.assertEnabled();
    const connection = this.readConnection();
    return this.request(
      connection,
      "GET",
      `/v1/agents/${encodeURIComponent(assertSafeId(agentId, "agentId"))}/deliveries/${encodeURIComponent(assertSafeId(deliveryId, "deliveryId"))}`,
    );
  }

  async pending(agentId: string): Promise<unknown> {
    this.assertEnabled();
    const connection = this.readConnection();
    return this.request(connection, "GET", `/v1/agents/${encodeURIComponent(assertSafeId(agentId, "agentId"))}/pending`);
  }

  async answerPrompt(input: { agentId: string; requestId: string; answers: Record<string, string[]> }): Promise<unknown> {
    this.assertEnabled();
    const connection = this.readConnection();
    return this.request(
      connection,
      "POST",
      `/v1/agents/${encodeURIComponent(assertSafeId(input.agentId, "agentId"))}/prompts/${encodeURIComponent(assertSafeId(input.requestId, "requestId"))}/answer`,
      { answers: input.answers },
    );
  }

  async respondApproval(input: { agentId: string; requestId: string; decision: "accept" | "decline"; confirm?: boolean }): Promise<unknown> {
    this.assertEnabled();
    if (input.decision === "accept") {
      requireConfirm(input.confirm, "Accepting an Open Bot approval");
    }
    const connection = this.readConnection();
    return this.request(
      connection,
      "POST",
      `/v1/agents/${encodeURIComponent(assertSafeId(input.agentId, "agentId"))}/approvals/${encodeURIComponent(assertSafeId(input.requestId, "requestId"))}/respond`,
      { decision: input.decision },
    );
  }

  async runRoutine(input: { agentId: string; routineId: string; payload?: string; waitId?: string }): Promise<unknown> {
    this.assertEnabled();
    const connection = this.readConnection();
    const body: Record<string, string> = {};
    if (input.payload !== undefined) body.payload = input.payload;
    if (input.waitId !== undefined) body.waitId = input.waitId;
    return this.request(
      connection,
      "POST",
      `/v1/agents/${encodeURIComponent(assertSafeId(input.agentId, "agentId"))}/routines/${encodeURIComponent(assertSafeId(input.routineId, "routineId"))}/run`,
      body,
    );
  }

  async newChat(agentId: string, confirm: boolean | undefined): Promise<unknown> {
    this.assertEnabled();
    requireConfirm(confirm, "Starting a new Open Bot chat (this clears the agent's context)");
    const connection = this.readConnection();
    return this.request(connection, "POST", `/v1/agents/${encodeURIComponent(assertSafeId(agentId, "agentId"))}/context/clear`);
  }

  private assertEnabled(): void {
    if (!this.options.enabled) {
      throw new BackendError("The Open Bot backend is disabled in config (backends.openbot.enabled is false).");
    }
  }

  private readConnection(): Connection {
    const dir = this.options.automationDir;
    const urlFile = path.join(dir, "url");
    const tokenFile = path.join(dir, "token");
    let baseUrl: string;
    let token: string;
    try {
      baseUrl = fs.readFileSync(urlFile, "utf8").trim();
      token = fs.readFileSync(tokenFile, "utf8").trim();
    } catch (error) {
      const code = (error as NodeJS.ErrnoException).code;
      if (code === "ENOENT") {
        throw new BackendError(
          `Open Bot is not running, or no agent has Local scripts turned on. Expected ${urlFile} and ${tokenFile}. Open Open Bot, open the agent's Permissions, turn on Local scripts, and try again.`,
          { unavailable: true },
        );
      }
      throw new BackendError(`Could not read Open Bot automation files in ${dir}: ${error instanceof Error ? error.message : String(error)}`);
    }
    if (!baseUrl || !token) {
      throw new BackendError(`Open Bot automation files in ${dir} are empty. Restart Open Bot with Local scripts enabled.`, {
        unavailable: true,
      });
    }
    let parsed: URL;
    try {
      parsed = new URL(baseUrl);
    } catch {
      throw new BackendError(`Open Bot wrote an invalid automation URL in ${urlFile}.`);
    }
    if (parsed.hostname !== "127.0.0.1" && parsed.hostname !== "localhost") {
      throw new BackendError(`Open Bot automation URL ${parsed.origin} is not a loopback address. Refusing to call it.`);
    }
    return { baseUrl: parsed.origin, token };
  }

  private async waitAll(connection: Connection, agentId: string, deliveries: string[], waitMs: number): Promise<unknown[]> {
    const deadline = Date.now() + waitMs;
    const results: unknown[] = [];
    for (const deliveryId of deliveries) {
      let latest: unknown = null;
      for (;;) {
        latest = await this.request(
          connection,
          "GET",
          `/v1/agents/${encodeURIComponent(agentId)}/deliveries/${encodeURIComponent(deliveryId)}`,
        );
        const status = asRecord(latest).status;
        if (typeof status === "string" && ENDED.has(status)) break;
        if (Date.now() >= deadline) break;
        await this.sleep(Math.min(500, Math.max(0, deadline - Date.now())));
      }
      results.push(latest);
    }
    return results;
  }

  private async request(connection: Connection, method: string, pathname: string, payload?: unknown): Promise<unknown> {
    let result;
    try {
      result = await this.http({
        url: `${connection.baseUrl}${pathname}`,
        method,
        headers: {
          authorization: `Bearer ${connection.token}`,
          ...(payload === undefined ? {} : { "content-type": "application/json" }),
        },
        body: payload === undefined ? undefined : JSON.stringify(payload),
        timeoutMs: this.options.timeoutMs,
      });
    } catch (error) {
      if (error instanceof BackendError && error.unavailable) {
        throw new BackendError(
          `Open Bot's Local scripts listener is not accepting connections at ${connection.baseUrl}. The app may have quit, or Local scripts was turned off. ${error.message}`,
          { unavailable: true, cause: error },
        );
      }
      throw error;
    }
    if (result.status === 401) {
      throw new BackendError(
        "Open Bot rejected the automation token (HTTP 401). The token changes every time Open Bot starts. Retry so the server re-reads the token file.",
      );
    }
    if (result.status === 403) {
      throw new BackendError(
        `Open Bot refused the request (HTTP 403). Local scripts may be off for this agent, or the Host header did not match 127.0.0.1. ${result.body.slice(0, 300)}`,
      );
    }
    if (result.status < 200 || result.status >= 300) {
      throw new BackendError(`Open Bot returned HTTP ${result.status} for ${method} ${pathname}. ${result.body.slice(0, 500)}`);
    }
    return parseJsonBody(result.body);
  }
}

function deliveryIds(receipt: unknown): string[] {
  const deliveries = asRecord(receipt).deliveries;
  if (!Array.isArray(deliveries)) return [];
  return deliveries
    .map((item) => asRecord(item).id)
    .filter((id): id is string => typeof id === "string" && id.length > 0);
}

function asRecord(value: unknown): Record<string, unknown> {
  return value && typeof value === "object" ? (value as Record<string, unknown>) : {};
}
