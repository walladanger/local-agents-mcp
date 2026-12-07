import assert from "node:assert/strict";
import test from "node:test";

import { OllamaClient } from "../src/backends/ollama.js";
import { json, mockHttp } from "./http-mock.js";

test("ollama lists models, chats without streaming, and refuses delete or pull without confirm", async () => {
  const mock = await mockHttp((request, response) => {
    if (request.method === "GET" && request.url === "/api/tags") {
      json(response, 200, { models: [{ name: "gemma2:9b", size: 10, details: { parameter_size: "9B" } }] });
      return;
    }
    if (request.method === "POST" && request.url === "/api/chat") {
      const body = JSON.parse(request.body) as { stream?: boolean; model?: string };
      assert.equal(body.stream, false);
      assert.equal(body.model, "gemma2:9b");
      json(response, 200, { model: "gemma2:9b", message: { role: "assistant", content: "blue" }, done: true });
      return;
    }
    json(response, 500, { error: `unexpected ${request.method} ${request.url}` });
  });
  try {
    const client = new OllamaClient({ enabled: true, baseUrl: mock.url, timeoutMs: 5_000, pullTimeoutMs: 5_000 });
    const models = (await client.listModels()) as { models: Array<{ name: string }> };
    assert.equal(models.models[0]?.name, "gemma2:9b");
    const chat = (await client.chat("gemma2:9b", [{ role: "user", content: "color?" }])) as { content: string };
    assert.equal(chat.content, "blue");
    await assert.rejects(client.delete("gemma2:9b", false), /confirm set to true/);
    await assert.rejects(client.pull("gemma2:9b", undefined), /confirm set to true/);
    assert.equal(mock.requests.some((request) => request.url === "/api/delete" || request.url === "/api/pull"), false);
  } finally {
    await mock.close();
  }
});

test("ollama reports a clear error when the server is down", async () => {
  const client = new OllamaClient({
    enabled: true,
    baseUrl: "http://127.0.0.1:1",
    timeoutMs: 2_000,
    pullTimeoutMs: 2_000,
  });
  await assert.rejects(client.listModels(), /Ollama is not running/);
});

test("a disabled ollama backend does not call the network", async () => {
  const client = new OllamaClient({ enabled: false, baseUrl: "http://127.0.0.1:1", timeoutMs: 1_000, pullTimeoutMs: 1_000 });
  await assert.rejects(client.ps(), /disabled in config/);
});
