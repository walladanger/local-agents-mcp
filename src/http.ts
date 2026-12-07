import { BackendError } from "./errors.js";

export interface HttpResult {
  status: number;
  body: string;
  contentType: string;
}

export interface HttpRequest {
  url: string;
  method: string;
  headers?: Record<string, string>;
  body?: string;
  timeoutMs: number;
}

export type HttpRequester = (request: HttpRequest) => Promise<HttpResult>;

export const fetchHttp: HttpRequester = async (request) => {
  const controller = new AbortController();
  const timer = setTimeout(() => controller.abort(), request.timeoutMs);
  try {
    const response = await fetch(request.url, {
      method: request.method,
      headers: request.headers,
      body: request.body,
      signal: controller.signal,
    });
    return {
      status: response.status,
      body: await response.text(),
      contentType: response.headers.get("content-type") ?? "",
    };
  } catch (error) {
    throw mapFetchError(request, error);
  } finally {
    clearTimeout(timer);
  }
};

export function mapFetchError(request: HttpRequest, error: unknown): BackendError {
  if (isAbort(error)) {
    return new BackendError(`Timed out after ${request.timeoutMs}ms calling ${request.method} ${originOf(request.url)}.`);
  }
  if (isNetworkFailure(error)) {
    const detail = errorCode(error) ?? causeText(error) ?? "connection failed";
    return new BackendError(
      `Nothing accepted a connection at ${originOf(request.url)} (${detail}). The app is not running, or the configured URL is wrong.`,
      { unavailable: true, cause: error },
    );
  }
  const message = error instanceof Error ? error.message : String(error);
  return new BackendError(`HTTP request failed for ${originOf(request.url)}: ${message}`, { cause: error });
}

export function originOf(url: string): string {
  try {
    const parsed = new URL(url);
    return `${parsed.origin}${parsed.pathname}`;
  } catch {
    return url.split("?")[0] ?? url;
  }
}

function isAbort(error: unknown): boolean {
  return error instanceof Error && error.name === "AbortError";
}

function isNetworkFailure(error: unknown): boolean {
  const codes = collectCodes(error);
  if (["ECONNREFUSED", "ENOTFOUND", "EHOSTUNREACH", "ENETUNREACH", "ECONNRESET", "EAI_AGAIN"].some((code) => codes.has(code))) {
    return true;
  }
  // Undici reports a refused or invalid local port as `TypeError: fetch failed`
  // with a cause such as `connect ECONNREFUSED` or `bad port`, and no error code.
  return error instanceof TypeError && /fetch failed/i.test(error.message);
}

function causeText(error: unknown): string | undefined {
  if (!error || typeof error !== "object" || !("cause" in error)) return undefined;
  const cause = (error as { cause?: unknown }).cause;
  return cause instanceof Error ? cause.message : undefined;
}

function errorCode(error: unknown): string | undefined {
  const codes = [...collectCodes(error)];
  return codes[0];
}

function collectCodes(error: unknown): Set<string> {
  const codes = new Set<string>();
  const seen = new Set<unknown>();
  const queue = [error];
  while (queue.length > 0 && seen.size < 12) {
    const current = queue.shift();
    if (!current || seen.has(current)) continue;
    seen.add(current);
    if (typeof current === "object") {
      const record = current as { code?: unknown; cause?: unknown; errors?: unknown };
      if (typeof record.code === "string") codes.add(record.code);
      if (record.cause) queue.push(record.cause);
      if (Array.isArray(record.errors)) queue.push(...record.errors);
    }
  }
  return codes;
}
