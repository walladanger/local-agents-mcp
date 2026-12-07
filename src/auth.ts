import { timingSafeEqual } from "node:crypto";

export function bearerMatches(header: string | undefined, token: string): boolean {
  const match = header ? /^Bearer\s+(\S+)\s*$/i.exec(header) : undefined;
  const presented = Buffer.from(match?.[1] ?? "");
  const expected = Buffer.from(token);
  if (presented.length !== expected.length) {
    timingSafeEqual(expected, expected);
    return false;
  }
  return timingSafeEqual(presented, expected);
}

export function hostAllowed(hostHeader: string | undefined, allowedHosts: readonly string[]): boolean {
  if (!hostHeader) return false;
  const hostname = hostnameOf(hostHeader);
  return allowedHosts.some((allowed) => allowed.toLowerCase() === hostname);
}

function hostnameOf(hostHeader: string): string {
  if (hostHeader.startsWith("[")) {
    const end = hostHeader.indexOf("]");
    return (end === -1 ? hostHeader : hostHeader.slice(1, end)).toLowerCase();
  }
  return (hostHeader.replace(/:\d+$/, "") || hostHeader).toLowerCase();
}

export function headerValue(value: string | string[] | undefined): string | undefined {
  if (Array.isArray(value)) return value[0];
  return value;
}
