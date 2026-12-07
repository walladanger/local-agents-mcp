import path from "node:path";

import { CodexRuns } from "./backends/codex.js";
import { OllamaClient } from "./backends/ollama.js";
import { OpenBotClient } from "./backends/openbot.js";
import { OpenCodeClient } from "./backends/opencode.js";
import { type AppConfig, publicConfigSummary } from "./config.js";
import { CallLogger } from "./logging.js";

export interface AppContext {
  config: AppConfig;
  version: string;
  logger: CallLogger;
  ollama: OllamaClient;
  opencode: OpenCodeClient;
  openbot: OpenBotClient;
  codex: CodexRuns;
}

export function createAppContext(config: AppConfig, version: string): AppContext {
  const logger = new CallLogger(config.logging.directory);
  logger.startup(publicConfigSummary(config));
  const timeoutMs = config.safety.requestTimeoutMs;
  return {
    config,
    version,
    logger,
    ollama: new OllamaClient({
      enabled: config.backends.ollama.enabled,
      baseUrl: config.backends.ollama.baseUrl,
      timeoutMs,
      pullTimeoutMs: config.backends.ollama.pullTimeoutMs,
    }),
    opencode: new OpenCodeClient({
      enabled: config.backends.opencode.enabled,
      baseUrl: config.backends.opencode.baseUrl,
      fallbackBaseUrls: config.backends.opencode.fallbackBaseUrls,
      api: config.backends.opencode.api,
      username: config.backends.opencode.username,
      password: config.backends.opencode.password,
      passwordFile: config.backends.opencode.passwordFile,
      timeoutMs,
      directoryAllowlist: config.safety.directoryAllowlist,
    }),
    openbot: new OpenBotClient({
      enabled: config.backends.openbot.enabled,
      automationDir: config.backends.openbot.automationDir,
      timeoutMs,
    }),
    codex: new CodexRuns({
      enabled: config.backends.codex.enabled,
      command: config.backends.codex.command,
      defaultSandbox: config.backends.codex.defaultSandbox,
      defaultApproval: config.backends.codex.defaultApproval,
      skipGitRepoCheck: config.backends.codex.skipGitRepoCheck,
      desktopHealthUrl: config.backends.codex.desktopHealthUrl,
      timeoutMs: config.safety.codexTimeoutMs,
      maxConcurrent: config.safety.maxConcurrentCodex,
      directoryAllowlist: config.safety.directoryAllowlist,
      stateDir: path.join(config.logging.directory, "codex-runs"),
    }),
  };
}
