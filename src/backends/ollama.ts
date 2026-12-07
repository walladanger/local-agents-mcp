import { BackendError, requireConfirm } from "../errors.js";
import { fetchHttp, type HttpRequester, originOf } from "../http.js";
import { parseJsonBody } from "../text.js";

export interface OllamaOptions {
  enabled: boolean;
  baseUrl: string;
  timeoutMs: number;
  pullTimeoutMs: number;
  http?: HttpRequester;
}

export interface ChatMessage {
  role: "system" | "user" | "assistant";
  content: string;
}

export class OllamaClient {
  private readonly http: HttpRequester;
  private readonly baseUrl: string;

  constructor(private readonly options: OllamaOptions) {
    this.http = options.http ?? fetchHttp;
    this.baseUrl = options.baseUrl.replace(/\/$/, "");
  }

  async status(): Promise<Record<string, unknown>> {
    this.assertEnabled();
    const version = await this.get("/api/version");
    return { running: true, baseUrl: this.baseUrl, version };
  }

  async listModels(): Promise<unknown> {
    this.assertEnabled();
    const body = (await this.get("/api/tags")) as { models?: unknown[] };
    const models = Array.isArray(body.models) ? body.models : [];
    return {
      baseUrl: this.baseUrl,
      models: models.map(summarizeModel),
    };
  }

  async ps(): Promise<unknown> {
    this.assertEnabled();
    const body = (await this.get("/api/ps")) as { models?: unknown[] };
    const models = Array.isArray(body.models) ? body.models : [];
    return {
      baseUrl: this.baseUrl,
      models: models.map((model) => {
        const record = asRecord(model);
        return {
          name: record.name ?? record.model,
          size: record.size,
          sizeVram: record.size_vram,
          contextLength: record.context_length,
          expiresAt: record.expires_at,
        };
      }),
    };
  }

  async show(model: string): Promise<unknown> {
    this.assertEnabled();
    return this.post("/api/show", { model }, this.options.timeoutMs);
  }

  async chat(model: string, messages: ChatMessage[], temperature?: number): Promise<unknown> {
    this.assertEnabled();
    const payload: Record<string, unknown> = { model, messages, stream: false };
    if (temperature !== undefined) payload.options = { temperature };
    const body = (await this.post("/api/chat", payload, this.options.timeoutMs)) as {
      message?: { role?: string; content?: string };
      model?: string;
      done?: boolean;
      done_reason?: string;
      eval_count?: number;
      prompt_eval_count?: number;
    };
    return {
      model: body.model ?? model,
      done: body.done,
      doneReason: body.done_reason,
      content: body.message?.content ?? "",
      role: body.message?.role ?? "assistant",
      evalCount: body.eval_count,
      promptEvalCount: body.prompt_eval_count,
    };
  }

  async pull(model: string, confirm: boolean | undefined): Promise<unknown> {
    this.assertEnabled();
    requireConfirm(confirm, `Pulling Ollama model "${model}"`);
    const body = await this.post("/api/pull", { model, stream: false }, this.options.pullTimeoutMs);
    return { model, result: body };
  }

  async delete(model: string, confirm: boolean | undefined): Promise<unknown> {
    this.assertEnabled();
    requireConfirm(confirm, `Deleting Ollama model "${model}"`);
    await this.request("DELETE", "/api/delete", { model }, this.options.timeoutMs);
    return { deleted: model };
  }

  private assertEnabled(): void {
    if (!this.options.enabled) {
      throw new BackendError("The Ollama backend is disabled in config (backends.ollama.enabled is false).");
    }
  }

  private get(pathname: string): Promise<unknown> {
    return this.request("GET", pathname, undefined, this.options.timeoutMs);
  }

  private post(pathname: string, payload: unknown, timeoutMs: number): Promise<unknown> {
    return this.request("POST", pathname, payload, timeoutMs);
  }

  private async request(method: string, pathname: string, payload: unknown, timeoutMs: number): Promise<unknown> {
    let result;
    try {
      result = await this.http({
        url: `${this.baseUrl}${pathname}`,
        method,
        headers: payload === undefined ? undefined : { "content-type": "application/json" },
        body: payload === undefined ? undefined : JSON.stringify(payload),
        timeoutMs,
      });
    } catch (error) {
      if (error instanceof BackendError && error.unavailable) {
        throw new BackendError(
          `Ollama is not running at ${this.baseUrl}. Start the Ollama app (it listens on port 11434 by default) and try again. ${error.message}`,
          { unavailable: true, cause: error },
        );
      }
      throw error;
    }
    if (result.status < 200 || result.status >= 300) {
      throw new BackendError(
        `Ollama returned HTTP ${result.status} for ${method} ${pathname} at ${originOf(this.baseUrl)}. ${result.body.slice(0, 500)}`,
      );
    }
    return parseJsonBody(result.body);
  }
}

function summarizeModel(model: unknown): Record<string, unknown> {
  const record = asRecord(model);
  const details = asRecord(record.details);
  return {
    name: record.name ?? record.model,
    size: record.size,
    digest: record.digest,
    modifiedAt: record.modified_at,
    parameterSize: details.parameter_size,
    quantization: details.quantization_level,
    family: details.family,
  };
}

function asRecord(value: unknown): Record<string, unknown> {
  return value && typeof value === "object" ? (value as Record<string, unknown>) : {};
}
