import assert from "node:assert/strict";
import test from "node:test";

import { redact } from "../src/redact.js";

test("redact strips bearer tokens, passwords, and free-text tool fields", () => {
  const value = redact({
    authorization: "Bearer super-secret-token",
    nested: { password: "hunter2", prompt: "do the thing with sk-live-123" },
    note: "Authorization: Bearer super-secret-token stays out of strings too",
  });
  const rendered = JSON.stringify(value);
  assert.equal(rendered.includes("super-secret-token"), false);
  assert.equal(rendered.includes("hunter2"), false);
  assert.equal(rendered.includes("sk-live-123"), false);
  assert.match(rendered, /redacted length=/);
});
