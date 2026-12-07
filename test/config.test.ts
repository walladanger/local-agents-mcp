import assert from "node:assert/strict";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import test from "node:test";

import { loadConfig } from "../src/config.js";

test("config expands env paths, reads the token from the environment, and refuses a public bind", () => {
  const home = fs.mkdtempSync(path.join(os.tmpdir(), "cfg-"));
  const logs = path.join(home, "logs");
  const file = path.join(home, "config.json");
  fs.writeFileSync(
    file,
    JSON.stringify({
      logging: { directory: logs },
      safety: { directoryAllowlist: ["${HOME}/work"] },
      auth: { tokenFile: "${HOME}/missing-token" },
    }),
  );
  const config = loadConfig({
    configPath: file,
    env: { HOME: home, LOCAL_AGENTS_MCP_TOKEN: "env-token", OPENCODE_PASSWORD: "hidden" },
    platform: "linux",
    home,
  });
  assert.equal(config.auth.token, "env-token");
  assert.equal(config.logging.directory, logs);
  assert.deepEqual(config.safety.directoryAllowlist, [path.join(home, "work")]);
  assert.equal(config.backends.ollama.baseUrl, "http://127.0.0.1:11434");
  assert.equal(config.backends.codex.defaultSandbox, "read-only");
  assert.equal(config.server.host, "127.0.0.1");

  fs.writeFileSync(file, JSON.stringify({ server: { host: "0.0.0.0" }, logging: { directory: logs } }));
  assert.throws(
    () => loadConfig({ configPath: file, env: { LOCAL_AGENTS_MCP_TOKEN: "env-token" }, platform: "linux", home }),
    /Refusing to bind/,
  );
});

test("config fails closed when no token is available", () => {
  const home = fs.mkdtempSync(path.join(os.tmpdir(), "cfg-"));
  const file = path.join(home, "config.json");
  fs.writeFileSync(file, JSON.stringify({ logging: { directory: path.join(home, "logs") } }));
  assert.throws(
    () => loadConfig({ configPath: file, env: {}, platform: "linux", home }),
    /No bearer token/,
  );
});
