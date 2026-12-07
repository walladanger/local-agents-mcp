import fs from "node:fs";
import os from "node:os";
import path from "node:path";

const WINDOWS_DRIVE = /^[A-Za-z]:[\\/]/;

export function expandConfigString(value: string, env: NodeJS.ProcessEnv = process.env): string {
  return value.replace(/\$\{([A-Za-z0-9_]+)\}/g, (_match, name: string) => env[name] ?? "");
}

export function assertAllowedDirectory(target: string, allowlist: readonly string[]): string {
  const resolved = path.resolve(target);
  if (allowlist.length === 0) {
    throw new Error(
      `No working directories are allowed yet. Add "${resolved}" or a parent directory to safety.directoryAllowlist in the config, then restart local-agents-mcp.`,
    );
  }
  const allowed = allowlist.some((root) => isInside(path.resolve(root), resolved));
  if (!allowed) {
    throw new Error(
      `Directory is outside the allowlist: ${resolved}. Allowed roots: ${allowlist.map((root) => path.resolve(root)).join(", ")}`,
    );
  }
  let stat: fs.Stats;
  try {
    stat = fs.statSync(resolved);
  } catch {
    throw new Error(`Working directory does not exist: ${resolved}`);
  }
  if (!stat.isDirectory()) throw new Error(`Working directory is not a directory: ${resolved}`);
  return resolved;
}

export function isInside(root: string, target: string): boolean {
  const left = fold(root);
  const right = fold(target);
  const relative = path.relative(left, right);
  if (relative === "") return true;
  if (relative.startsWith("..") || path.isAbsolute(relative)) return false;
  return true;
}

function fold(value: string): string {
  return process.platform === "win32" ? value.toLowerCase() : value;
}

export function logDirectoryCandidates(
  configured: string | undefined,
  platform: NodeJS.Platform,
  env: NodeJS.ProcessEnv,
  home = os.homedir(),
): string[] {
  const candidates: string[] = [];
  if (configured && (platform === "win32" || !WINDOWS_DRIVE.test(configured))) candidates.push(configured);
  if (!configured && platform === "win32") candidates.push("D:\\DEBUGGING LOGS");
  const localAppData = env.LOCALAPPDATA;
  if (localAppData) candidates.push(path.join(localAppData, "local-agents-mcp", "logs"));
  const stateHome = env.XDG_STATE_HOME ?? path.join(home, ".local", "state");
  candidates.push(path.join(stateHome, "local-agents-mcp", "logs"));
  candidates.push(path.join(home, ".local-agents-mcp", "logs"));
  return unique(candidates);
}

export function resolveLogDirectory(candidates: readonly string[]): string {
  const failures: string[] = [];
  for (const candidate of candidates) {
    try {
      fs.mkdirSync(candidate, { recursive: true });
      return candidate;
    } catch (error) {
      const message = error instanceof Error ? error.message : String(error);
      failures.push(`${candidate} (${message})`);
    }
  }
  throw new Error(`Could not create a log directory. Tried: ${failures.join("; ")}`);
}

export function defaultConfigPath(env: NodeJS.ProcessEnv = process.env, home = os.homedir()): string {
  if (env.APPDATA) return path.join(env.APPDATA, "local-agents-mcp", "config.json");
  const configHome = env.XDG_CONFIG_HOME ?? path.join(home, ".config");
  return path.join(configHome, "local-agents-mcp", "config.json");
}

export function defaultTokenPath(env: NodeJS.ProcessEnv = process.env, home = os.homedir()): string {
  if (env.APPDATA) return path.join(env.APPDATA, "local-agents-mcp", "token");
  const configHome = env.XDG_CONFIG_HOME ?? path.join(home, ".config");
  return path.join(configHome, "local-agents-mcp", "token");
}

export function defaultOpenBotAutomationDir(env: NodeJS.ProcessEnv = process.env, home = os.homedir()): string {
  if (env.APPDATA) return path.join(env.APPDATA, "OpenBot", "automation");
  if (process.platform === "darwin") return path.join(home, "Library", "Application Support", "OpenBot", "automation");
  const configHome = env.XDG_CONFIG_HOME ?? path.join(home, ".config");
  return path.join(configHome, "OpenBot", "automation");
}

function unique(values: string[]): string[] {
  const seen = new Set<string>();
  const out: string[] = [];
  for (const value of values) {
    const key = process.platform === "win32" ? value.toLowerCase() : value;
    if (seen.has(key)) continue;
    seen.add(key);
    out.push(value);
  }
  return out;
}
