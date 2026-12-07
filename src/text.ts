export function capText(text: string, maxChars: number): { text: string; truncated: boolean; originalChars: number } {
  if (text.length <= maxChars) return { text, truncated: false, originalChars: text.length };
  const omitted = text.length - maxChars;
  return {
    text: `${text.slice(0, maxChars)}\n… truncated ${omitted} characters`,
    truncated: true,
    originalChars: text.length,
  };
}

export function toolJson(value: unknown, maxChars: number): { content: [{ type: "text"; text: string }] } {
  const rendered = capText(stableJson(value), maxChars);
  return { content: [{ type: "text", text: rendered.text }] };
}

export function toolError(message: string, maxChars: number): {
  isError: true;
  content: [{ type: "text"; text: string }];
} {
  return { isError: true, content: [{ type: "text", text: capText(message, maxChars).text }] };
}

export function stableJson(value: unknown): string {
  try {
    return JSON.stringify(value, null, 2) ?? "null";
  } catch {
    return String(value);
  }
}

export function parseJsonBody(text: string): unknown {
  const trimmed = text.trim();
  if (!trimmed) return null;
  try {
    return JSON.parse(trimmed) as unknown;
  } catch {
    return { unparsed: trimmed };
  }
}

export function clip(value: string, max: number): string {
  const normalized = value.replace(/\s+/g, " ").trim();
  if (normalized.length <= max) return normalized;
  return `${normalized.slice(0, max - 1)}…`;
}
