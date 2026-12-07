import assert from "node:assert/strict";
import fs from "node:fs";
import http from "node:http";
import os from "node:os";
import path from "node:path";
import test from "node:test";

import { Client, StreamableHTTPClientTransport } from "@modelcontextprotocol/client";

import { loadConfig } from "../src/config.js";
import { createAppContext } from "../src/context.js";
import { startHttpServer } from "../src/http-server.js";
import { json, mockHttp } from "./http-mock.js";

test("streamable HTTP requires a bearer token and calls Ollama through a tool", async () => {
  const home = fs.mkdtempSync(path.join(os.tmpdir(), "srv-"));
  const logs = path.join(home, "logs");
  const ollama = await mockHttp((request, response) => {
    if (request.method === "GET" && request.url === "/api/tags") {
      json(response, 200, { models: [{ name: "qwen2.5:7b", size: 1, details: {} }] });
      return;
    }
    if (request.method === "DELETE") {
      json(response, 200, { ok: true });
      return;
    }
    json(response, 404, { error: request.url });
  });
  const configFile = path.join(home, "config.json");
  fs.writeFileSync(
    configFile,
    JSON.stringify({
      server: { host: "127.0.0.1", port: 0, allowedHosts: ["127.0.0.1", "localhost"] },
      logging: { directory: logs },
      backends: { ollama: { baseUrl: ollama.url }, opencode: { enabled: false }, openbot: { enabled: false }, codex: { enabled: false } },
    }),
  );
  const config = loadConfig({
    configPath: configFile,
    env: { LOCAL_AGENTS_MCP_TOKEN: "test-token-value" },
    platform: "linux",
    home,
  });
  const context = createAppContext(config, "test");
  const listening = await startHttpServer(context);
  const transport = new StreamableHTTPClientTransport(new URL(listening.url), {
    authProvider: { token: async () => "test-token-value" },
  });
  const client = new Client({ name: "test", version: "0.0.0" });
  try {
    const unauthenticated = await fetch(listening.url, {
      method: "POST",
      headers: { "content-type": "application/json", accept: "application/json, text/event-stream" },
      body: "{}",
    });
    assert.equal(unauthenticated.status, 401);
    const foreignHost = await httpStatus(listening.port, { host: "evil.example" });
    assert.equal(foreignHost, 403);
    const health = await fetch(`http://127.0.0.1:${listening.port}/healthz`);
    assert.equal(health.status, 200);
    await client.connect(transport);
    const listed = await client.listTools();
    const names = listed.tools.map((tool) => tool.name).sort();
    for (const required of [
      "ollama_list_models",
      "ollama_chat",
      "ollama_ps",
      "ollama_pull",
      "ollama_delete",
      "opencode_list_sessions",
      "opencode_prompt",
      "opencode_get_messages",
      "opencode_abort",
      "openbot_list_agents",
      "openbot_send_message",
      "openbot_get_delivery",
      "codex_run",
      "codex_status",
      "codex_result",
      "codex_desktop_status",
    ]) {
      assert.ok(names.includes(required), `missing tool ${required}`);
    }
    const models = await client.callTool({ name: "ollama_list_models", arguments: {} });
    assert.match(JSON.stringify(models), /qwen2.5:7b/);
    const deleted = await client.callTool({ name: "ollama_delete", arguments: { model: "qwen2.5:7b" } });
    assert.match(JSON.stringify(deleted), /confirm set to true/);
    assert.equal(ollama.requests.some((request) => request.method === "DELETE"), false);
    const disabled = await client.callTool({ name: "opencode_list_sessions", arguments: {} });
    assert.match(JSON.stringify(disabled), /disabled in config/);

    const logText = fs.readdirSync(logs).filter((name) => name.endsWith(".jsonl")).map((name) => fs.readFileSync(path.join(logs, name), "utf8")).join("\n");
    assert.equal(logText.includes("test-token-value"), false);
  } finally {
    await client.close().catch(() => undefined);
    await listening.close();
    await ollama.close();
  }
});

function httpStatus(port: number, headers: Record<string, string>): Promise<number> {
  return new Promise((resolve, reject) => {
    const request = http.request({ hostname: "127.0.0.1", port, path: "/mcp", method: "GET", headers }, (response) => {
      response.resume();
      resolve(response.statusCode ?? 0);
    });
    request.on("error", reject);
    request.end();
  });
}
