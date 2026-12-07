const SECRET_KEY = /^(token|password|authorization|secret|api[-_]?key|headers|bearer|clientsecret|client_secret)$/i;
const FREE_TEXT_KEY = /^(text|prompt|payload|content|message|answers|input|body)$/i;
const BEARER = /Bearer\s+[A-Za-z0-9._~+/-=]+/gi;
const BASIC = /Basic\s+[A-Za-z0-9+/=]+/gi;

/** Replace secrets and free-text fields before anything is written to a log. */
export function redact(value: unknown, depth = 0): unknown {
  if (depth > 8) return "[max depth]";
  if (typeof value === "string") return redactString(value);
  if (typeof value === "number" || typeof value === "boolean" || value === null || value === undefined) return value;
  if (Array.isArray(value)) return value.map((item) => redact(item, depth + 1));
  if (typeof value === "object") {
    const out: Record<string, unknown> = {};
    for (const [key, item] of Object.entries(value)) {
      if (SECRET_KEY.test(key)) {
        out[key] = "[redacted]";
        continue;
      }
      if (FREE_TEXT_KEY.test(key) && typeof item === "string") {
        out[key] = `[redacted length=${item.length}]`;
        continue;
      }
      out[key] = redact(item, depth + 1);
    }
    return out;
  }
  return redactString(String(value));
}

export function redactString(value: string): string {
  return value.replace(BEARER, "Bearer [redacted]").replace(BASIC, "Basic [redacted]");
}
