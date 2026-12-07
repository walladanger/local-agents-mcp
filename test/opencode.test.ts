import assert from "node:assert/strict";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import test from "node:test";

import { OpenCodeClient } from "../src/backends/opencode.js";
import { json, mockHttp } from "./http-mock.js";

test("opencode uses the current API to queue a prompt and interrupt it", async () => {
  const work = fs.mkdtempSync(path.join(os.tmpdir(), "oc-work-"));
  const mock = await mockHttp((request, response) => {
    const url = new URL(request.url, "http://127.0.0.1");
    if (request.method === "GET" && url.pathname === "/api/info") {
      json(response, 200, { name: "opencode" });
      return;
    }
    if (request.method === "POST" && url.pathname === "/api/session") {
      const body = JSON.parse(request.body) as { location?: { directory?: string } };
      assert.equal(body.location?.directory, work);
      json(response, 200, { data: { id: "ses_1", title: "hello" } });
      return;
    }
    if (request.method === "POST" && url.pathname === "/api/session/ses_1/prompt") {
      const body = JSON.parse(request.body) as { prompt?: { text?: string } };
      assert.equal(body.prompt?.text, "review the diff");
      json(response, 200, { data: { id: "msg_1" } });
      return;
    }
    if (request.method === "GET" && url.pathname === "/api/session/ses_1/message") {
      json(response, 200, {
        data: [{ id: "msg_2", role: "assistant", parts: [{ type: "text", text: "looks fine" }] }],
      });
      return;
    }
    if (request.method === "POST" && url.pathname === "/api/session/ses_1/interrupt") {
      json(response, 200, { interrupted: true });
      return;
    }
    json(response, 404, { error: url.pathname });
  });
  try {
    const client = new OpenCodeClient({
      enabled: true,
      baseUrl: mock.url,
      fallbackBaseUrls: [],
      api: "auto",
      username: "opencode",
      password: "pw",
      timeoutMs: 5_000,
      directoryAllowlist: [work],
    });
    const prompted = (await client.prompt({ directory: work, text: "review the diff" })) as { sessionId: string };
    assert.equal(prompted.sessionId, "ses_1");
    const messages = (await client.getMessages({ sessionId: "ses_1" })) as { messages: Array<{ text: string }> };
    assert.equal(messages.messages[0]?.text, "looks fine");
    const aborted = (await client.abort("ses_1")) as { endpoint: string };
    assert.equal(aborted.endpoint, "/api/session/ses_1/interrupt");
    const authorization = mock.requests[0]?.headers.authorization;
    assert.equal(typeof authorization, "string");
    assert.match(String(authorization), /^Basic /);
  } finally {
    await mock.close();
  }
});

test("opencode falls back to the legacy abort route", async () => {
  const primaryDown = "http://127.0.0.1:1";
  const mock = await mockHttp((request, response) => {
    const url = new URL(request.url, "http://127.0.0.1");
    if (url.pathname === "/api/info") {
      json(response, 404, { error: "no" });
      return;
    }
    if (request.method === "GET" && url.pathname === "/session") {
      json(response, 200, [{ id: "ses_old", title: "legacy" }]);
      return;
    }
    if (request.method === "POST" && url.pathname === "/session/ses_old/abort") {
      json(response, 200, true);
      return;
    }
    json(response, 404, { error: url.pathname });
  });
  try {
    const client = new OpenCodeClient({
      enabled: true,
      baseUrl: primaryDown,
      fallbackBaseUrls: [mock.url],
      api: "auto",
      username: "opencode",
      timeoutMs: 2_000,
      directoryAllowlist: [],
    });
    const sessions = (await client.listSessions({})) as { sessions: Array<{ id: string }> };
    assert.equal(sessions.sessions[0]?.id, "ses_old");
    const aborted = (await client.abort("ses_old")) as { endpoint: string };
    assert.equal(aborted.endpoint, "/session/ses_old/abort");
  } finally {
    await mock.close();
  }
});

test("opencode rejects a directory outside the allowlist before calling the server", async () => {
  const client = new OpenCodeClient({
    enabled: true,
    baseUrl: "http://127.0.0.1:9",
    fallbackBaseUrls: [],
    api: "current",
    username: "opencode",
    timeoutMs: 1_000,
    directoryAllowlist: [],
  });
  const outside = fs.mkdtempSync(path.join(os.tmpdir(), "oc-deny-"));
  await assert.rejects(client.prompt({ directory: outside, text: "nope" }), /directoryAllowlist/);
});
