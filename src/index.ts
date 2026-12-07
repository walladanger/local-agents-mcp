#!/usr/bin/env node
import fs from "node:fs";
import path from "node:path";
import { fileURLToPath } from "node:url";

import { serveStdio } from "@modelcontextprotocol/server/stdio";

import { loadConfig } from "./config.js";
import { createAppContext } from "./context.js";
import { BackendError } from "./errors.js";
import { startHttpServer } from "./http-server.js";
import { defaultConfigPath } from "./paths.js";
import { createMcpServer } from "./tools.js";

interface Cli {
  stdio: boolean;
  configPath?: string;
}

function main(): void {
  const cli = parseArgs(process.argv.slice(2));
  const version = readVersion();
  const configPath = cli.configPath ?? process.env.LOCAL_AGENTS_MCP_CONFIG ?? existingDefaultConfig();
  const config = loadConfig(configPath ? { configPath } : {});
  const context = createAppContext(config, version);
  if (!cli.stdio) styleConsole();
  if (cli.stdio) {
    console.error(`local-agents-mcp ${version} speaking MCP on stdio`);
    const handle = serveStdio(() => createMcpServer(context));
    const stop = () => {
      void handle.close();
    };
    process.once("SIGINT", stop);
    process.once("SIGTERM", stop);
    return;
  }
  startHttpServer(context)
    .then((listening) => {
      console.error(`local-agents-mcp ${version} listening on ${listening.url}`);
      console.error("Send header: Authorization: Bearer <token>");
      console.error(`Logs: ${config.logging.directory}`);
      const stop = () => {
        void listening.close().finally(() => process.exit(0));
      };
      process.once("SIGINT", stop);
      process.once("SIGTERM", stop);
    })
    .catch((error: unknown) => fail(error));
}

function parseArgs(argv: string[]): Cli {
  let stdio = false;
  let configPath: string | undefined;
  for (let index = 0; index < argv.length; index += 1) {
    const arg = argv[index];
    if (arg === "--stdio") stdio = true;
    else if (arg === "--http") stdio = false;
    else if (arg === "--config") {
      configPath = argv[index + 1];
      if (!configPath) throw new BackendError("Missing a path after --config.");
      index += 1;
    } else if (arg === "--help" || arg === "-h") {
      console.error("Usage: local-agents-mcp [--http | --stdio] [--config path]");
      process.exit(0);
    } else if (arg) {
      throw new BackendError(`Unknown argument ${arg}. Usage: local-agents-mcp [--http | --stdio] [--config path]`);
    }
  }
  return { stdio, configPath };
}

function existingDefaultConfig(): string | undefined {
  const candidate = defaultConfigPath();
  return fs.existsSync(candidate) ? candidate : undefined;
}

function readVersion(): string {
  try {
    const file = path.join(path.dirname(fileURLToPath(import.meta.url)), "..", "package.json");
    const parsed = JSON.parse(fs.readFileSync(file, "utf8")) as { version?: string };
    return parsed.version ?? "0.0.0";
  } catch {
    return "0.0.0";
  }
}

function styleConsole(): void {
  process.title = "Local Agents MCP";
  if (!process.stdout.isTTY) return;
  process.stdout.write("\u001b]0;Local Agents MCP\u0007");
  process.stdout.write("\u001b[30;43m");
}

function fail(error: unknown): never {
  const message = error instanceof Error ? error.message : String(error);
  console.error(message);
  process.exit(1);
}

try {
  main();
} catch (error) {
  fail(error);
}
