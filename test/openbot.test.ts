import assert from "node:assert/strict";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import test from "node:test";

import { OpenBotClient } from "../src/backends/openbot.js";
import { json, mockHttp } from "./http-mock.js";

test("openbot reads the automation files and sends a bearer token", async () => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), "ob-"));
  const mock = await mockHttp((request, response) => {
    assert.equal(request.headers.authorization, "Bearer local-token");
    assert.equal(request.headers.origin, undefined);
    const url = new URL(request.url, "http://127.0.0.1");
    if (request.method === "GET" && url.pathname === "/v1/agents") {
      json(response, 200, [{ id: "agent-1", name: "Ada", routines: [] }]);
      return;
    }
    if (request.method === "POST" && url.pathname === "/v1/agents/agent-1/messages") {
      const body = JSON.parse(request.body) as { text: string; clientMessageId: string };
      assert.equal(body.text, "run the tests");
      assert.equal(body.clientMessageId, "retry-1");
      json(response, 202, { messageId: "m1", deliveries: [{ id: "d1", status: "queued" }] });
      return;
    }
    if (request.method === "GET" && url.pathname === "/v1/agents/agent-1/deliveries/d1") {
      json(response, 200, { id: "d1", status: "completed", answer: "all green" });
      return;
    }
    json(response, 404, { error: url.pathname });
  });
  fs.writeFileSync(path.join(dir, "url"), `${mock.url}\n`);
  fs.writeFileSync(path.join(dir, "token"), "local-token\n");
  try {
    const client = new OpenBotClient({ enabled: true, automationDir: dir, timeoutMs: 5_000, sleep: async () => undefined });
    const agents = (await client.listAgents()) as { agents: Array<{ name: string }> };
    assert.equal(agents.agents[0]?.name, "Ada");
    const sent = (await client.sendMessage({
      agentId: "agent-1",
      text: "run the tests",
      clientMessageId: "retry-1",
      waitMs: 1_000,
    })) as { deliveries?: Array<{ answer?: string }> };
    assert.equal(sent.deliveries?.[0]?.answer, "all green");
    await assert.rejects(client.respondApproval({ agentId: "agent-1", requestId: "req-1", decision: "accept" }), /confirm set to true/);
    await assert.rejects(client.newChat("agent-1", false), /confirm set to true/);
  } finally {
    await mock.close();
  }
});

test("openbot explains when Local scripts is not running", async () => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), "ob-missing-"));
  const client = new OpenBotClient({ enabled: true, automationDir: dir, timeoutMs: 1_000 });
  await assert.rejects(client.listAgents(), /Local scripts/);
});
