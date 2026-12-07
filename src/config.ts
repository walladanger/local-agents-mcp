import fs from "node:fs";
import { z } from "zod";

import { BackendError } from "./errors.js";
import {
  defaultOpenBotAutomationDir,
  defaultTokenPath,
  expandConfigString,
  logDirectoryCandidates,
  resolveLogDirectory,
} from "./paths.js";

const sandboxSchema = z.enum(["read-only", "workspace-write", "danger-full-access"]);
const approvalSchema = z.enum(["never", "on-request"]);

const fileSchema = z
  .object({
    server: z
      .object({
        host: z.string().min(1).default("127.0.0.1"),
        port: z.number().int().min(0).max(65535).default(8787),
        allowedHosts: z.array(z.string().min(1)).default(["127.0.0.1", "localhost"]),
        allowNonLoopback: z.boolean().default(false),
      })
      .default({ host: "127.0.0.1", port: 8787, allowedHosts: ["127.0.0.1", "localhost"], allowNonLoopback: false }),
    auth: z
      .object({
        token: z.string().min(1).optional(),
        tokenFile: z.string().min(1).optional(),
      })
      .default({}),
    logging: z
      .object({
        directory: z.string().min(1).optional(),
      })
      .default({}),
    safety: z
      .object({
        directoryAllowlist: z.array(z.string().min(1)).default([]),
        maxOutputChars: z.number().int().positive().max(2_000_000).default(100_000),
        requestTimeoutMs: z.number().int().positive().max(3_600_000).default(120_000),
        codexTimeoutMs: z.number().int().positive().max(86_400_000).default(1_800_000),
        maxToolWaitMs: z.number().int().min(0).max(120_000).default(25_000),
        maxConcurrentCodex: z.number().int().positive().max(8).default(2),
      })
      .default({
        directoryAllowlist: [],
        maxOutputChars: 100_000,
        requestTimeoutMs: 120_000,
        codexTimeoutMs: 1_800_000,
        maxToolWaitMs: 25_000,
        maxConcurrentCodex: 2,
      }),
    backends: z
      .object({
        ollama: z
          .object({
            enabled: z.boolean().default(true),
            baseUrl: z.string().min(1).default("http://127.0.0.1:11434"),
            pullTimeoutMs: z.number().int().positive().max(86_400_000).default(600_000),
          })
          .default({ enabled: true, baseUrl: "http://127.0.0.1:11434", pullTimeoutMs: 600_000 }),
        opencode: z
          .object({
            enabled: z.boolean().default(true),
            baseUrl: z.string().min(1).default("http://127.0.0.1:4096"),
            fallbackBaseUrls: z.array(z.string().min(1)).default(["http://127.0.0.1:28894"]),
            api: z.enum(["auto", "current", "legacy"]).default("auto"),
            username: z.string().min(1).default("opencode"),
            password: z.string().optional(),
            passwordFile: z.string().min(1).optional(),
          })
          .default({
            enabled: true,
            baseUrl: "http://127.0.0.1:4096",
            fallbackBaseUrls: ["http://127.0.0.1:28894"],
            api: "auto",
            username: "opencode",
          }),
        openbot: z
          .object({
            enabled: z.boolean().default(true),
            automationDir: z.string().min(1).optional(),
          })
          .default({ enabled: true }),
        codex: z
          .object({
            enabled: z.boolean().default(true),
            command: z.string().min(1).default("codex"),
            defaultSandbox: sandboxSchema.default("read-only"),
            defaultApproval: approvalSchema.default("never"),
            skipGitRepoCheck: z.boolean().default(true),
            desktopHealthUrl: z.string().min(1).optional(),
          })
          .default({
            enabled: true,
            command: "codex",
            defaultSandbox: "read-only",
            defaultApproval: "never",
            skipGitRepoCheck: true,
          }),
      })
      .default({
        ollama: { enabled: true, baseUrl: "http://127.0.0.1:11434", pullTimeoutMs: 600_000 },
        opencode: {
          enabled: true,
          baseUrl: "http://127.0.0.1:4096",
          fallbackBaseUrls: ["http://127.0.0.1:28894"],
          api: "auto",
          username: "opencode",
        },
        openbot: { enabled: true },
        codex: {
          enabled: true,
          command: "codex",
          defaultSandbox: "read-only",
          defaultApproval: "never",
          skipGitRepoCheck: true,
        },
      }),
  });

export type AppConfig = z.infer<typeof fileSchema> & {
  auth: { token: string; tokenFile?: string };
  logging: { directory: string };
  backends: z.infer<typeof fileSchema>["backends"] & {
    openbot: { enabled: boolean; automationDir: string };
  };
};

export interface LoadConfigInput {
  configPath?: string;
  env?: NodeJS.ProcessEnv;
  platform?: NodeJS.Platform;
  home?: string;
}

export function loadConfig(input: LoadConfigInput = {}): AppConfig {
  const env = input.env ?? process.env;
  const platform = input.platform ?? process.platform;
  const raw = input.configPath ? readJsonFile(input.configPath) : {};
  const parsed = fileSchema.safeParse(raw);
  if (!parsed.success) {
    const details = parsed.error.issues.map((issue) => `${issue.path.join(".") || "(root)"}: ${issue.message}`).join("; ");
    throw new BackendError(`Config is invalid: ${details}`);
  }
  const config = expandPaths(parsed.data, env);
  const token = resolveToken(config, env);
  const loggingDirectory = resolveLogDirectory(
    logDirectoryCandidates(config.logging.directory, platform, env, input.home),
  );
  const automationDir = config.backends.openbot.automationDir ?? defaultOpenBotAutomationDir(env, input.home);
  assertLoopback(config.server.host, config.server.allowNonLoopback);
  return {
    ...config,
    auth: { token, tokenFile: config.auth.tokenFile },
    logging: { directory: loggingDirectory },
    backends: {
      ...config.backends,
      openbot: { ...config.backends.openbot, automationDir },
    },
  };
}

function expandPaths(config: z.infer<typeof fileSchema>, env: NodeJS.ProcessEnv): z.infer<typeof fileSchema> {
  const expand = (value: string | undefined) => (value === undefined ? undefined : expandConfigString(value, env));
  return {
    ...config,
    auth: { ...config.auth, tokenFile: expand(config.auth.tokenFile) },
    logging: { directory: expand(config.logging.directory) },
    safety: {
      ...config.safety,
      directoryAllowlist: config.safety.directoryAllowlist.map((entry) => expandConfigString(entry, env)),
    },
    backends: {
      ...config.backends,
      opencode: {
        ...config.backends.opencode,
        passwordFile: expand(config.backends.opencode.passwordFile),
      },
      openbot: {
        ...config.backends.openbot,
        automationDir: expand(config.backends.openbot.automationDir),
      },
      codex: {
        ...config.backends.codex,
        command: expandConfigString(config.backends.codex.command, env),
      },
    },
  };
}

function resolveToken(config: z.infer<typeof fileSchema>, env: NodeJS.ProcessEnv): string {
  const fromEnv = env.LOCAL_AGENTS_MCP_TOKEN?.trim();
  if (fromEnv) return fromEnv;
  if (config.auth.token?.trim()) return config.auth.token.trim();
  const tokenFile = config.auth.tokenFile ?? defaultTokenPath(env);
  try {
    const token = fs.readFileSync(tokenFile, "utf8").trim();
    if (token) return token;
  } catch (error) {
    const code = (error as NodeJS.ErrnoException).code;
    if (code !== "ENOENT") {
      throw new BackendError(`Could not read the bearer token file ${tokenFile}: ${(error as Error).message}`);
    }
  }
  throw new BackendError(
    "No bearer token is configured. Set LOCAL_AGENTS_MCP_TOKEN, auth.tokenFile, or auth.token. The Windows install script writes a token file for you.",
  );
}

function assertLoopback(host: string, allowNonLoopback: boolean): void {
  const normalized = host.replace(/^\[|\]$/g, "").toLowerCase();
  const loopback = normalized === "127.0.0.1" || normalized === "localhost" || normalized === "::1";
  if (!loopback && !allowNonLoopback) {
    throw new BackendError(
      `Refusing to bind ${host}. Keep the server on 127.0.0.1 and publish it with a Cloudflare Tunnel. Set server.allowNonLoopback to true only if you have another network control in front of it.`,
    );
  }
}

function readJsonFile(file: string): unknown {
  let text: string;
  try {
    text = fs.readFileSync(file, "utf8");
  } catch (error) {
    throw new BackendError(`Could not read config file ${file}: ${(error as Error).message}`);
  }
  try {
    return JSON.parse(text) as unknown;
  } catch (error) {
    throw new BackendError(`Config file ${file} is not JSON: ${(error as Error).message}`);
  }
}

export function publicConfigSummary(config: AppConfig): Record<string, unknown> {
  return {
    listen: `${config.server.host}:${config.server.port}`,
    allowedHosts: config.server.allowedHosts,
    logDirectory: config.logging.directory,
    directoryAllowlist: config.safety.directoryAllowlist,
    backends: {
      ollama: { enabled: config.backends.ollama.enabled, baseUrl: config.backends.ollama.baseUrl },
      opencode: {
        enabled: config.backends.opencode.enabled,
        baseUrl: config.backends.opencode.baseUrl,
        fallbackBaseUrls: config.backends.opencode.fallbackBaseUrls,
        api: config.backends.opencode.api,
        username: config.backends.opencode.username,
        passwordConfigured: Boolean(config.backends.opencode.password || config.backends.opencode.passwordFile),
      },
      openbot: { enabled: config.backends.openbot.enabled, automationDir: config.backends.openbot.automationDir },
      codex: {
        enabled: config.backends.codex.enabled,
        command: config.backends.codex.command,
        defaultSandbox: config.backends.codex.defaultSandbox,
        defaultApproval: config.backends.codex.defaultApproval,
        desktopHealthConfigured: Boolean(config.backends.codex.desktopHealthUrl),
      },
    },
  };
}
