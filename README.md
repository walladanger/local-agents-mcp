# local-agents-mcp

One process on the Windows PC exposes Ollama, Open Bot, OpenCode, and Codex to a remote MCP client. The client speaks [Streamable HTTP](https://modelcontextprotocol.io). The server binds to `127.0.0.1`, requires a bearer token, and is meant to be published with a Cloudflare Tunnel plus an Access service token.

Stdio is also available for a client on the same machine. The logon task uses HTTP and does not open a console window.

## Tool list

| Tool | What it calls |
| --- | --- |
| `local_agents_status` | Each enabled backend, and a clear error when that app is not running |
| `ollama_list_models` | `GET /api/tags` |
| `ollama_ps` | `GET /api/ps` |
| `ollama_show` | `POST /api/show` |
| `ollama_chat` | `POST /api/chat` with `stream: false` |
| `ollama_pull` | `POST /api/pull` with `stream: false`. Refuses unless `confirm` is true |
| `ollama_delete` | `DELETE /api/delete`. Refuses unless `confirm` is true |
| `opencode_list_sessions` | `GET /api/session` or legacy `GET /session` |
| `opencode_prompt` | Creates a session when `sessionId` is omitted, then queues a message |
| `opencode_get_messages` | `GET /api/session/{id}/message` or legacy `GET /session/{id}/message` |
| `opencode_abort` | Current `POST /api/session/{id}/interrupt`, or legacy `POST /session/{id}/abort` |
| `openbot_list_agents` | `GET /v1/agents` on Open Bot's Local scripts listener |
| `openbot_send_message` | `POST /v1/agents/{id}/messages`. Optional `waitMs` polls the delivery |
| `openbot_get_delivery` | `GET /v1/agents/{id}/deliveries/{deliveryId}` |
| `openbot_pending` | `GET /v1/agents/{id}/pending` |
| `openbot_answer_prompt` | `POST /v1/agents/{id}/prompts/{requestId}/answer` |
| `openbot_respond_approval` | `POST .../approvals/{requestId}/respond`. `accept` requires `confirm: true` |
| `openbot_run_routine` | `POST /v1/agents/{id}/routines/{routineId}/run` |
| `openbot_new_chat` | `POST /v1/agents/{id}/context/clear`. Requires `confirm: true` |
| `codex_run` | `codex exec --json`, prompt on stdin, returns a run id immediately |
| `codex_status` | The in-memory run, plus the record written under the log directory |
| `codex_result` | The final message from `--output-last-message`, or a note that it is still running |
| `codex_cancel` | Stops that `codex exec` process |
| `codex_desktop_status` | `GET` of `backends.codex.desktopHealthUrl` when set. Does not run a task |

Disabled backends stay in the tool list and return `disabled in config` without calling the app.

## How each backend is reached

### Ollama

HTTP to `http://127.0.0.1:11434`, which is Ollama's default local port. No API key. A refused connection is reported as "Ollama is not running". Pull and delete are separate tools and do nothing until the caller passes `confirm: true`.

### OpenCode

HTTP to the local OpenCode server. The client tries `backends.opencode.baseUrl` (default `http://127.0.0.1:4096`, which is `opencode serve`) and then each `fallbackBaseUrls` entry (default `http://127.0.0.1:28894`, the OpenCode 2 Windows service port) only when nothing is listening.

API shape is detected per process:

- Current servers answer `GET /api/info`. Prompts are `POST /api/session/{id}/prompt` with `{ "prompt": { "text": "..." } }`. Abort is `POST /api/session/{id}/interrupt`. A new session can include `{ "location": { "directory": "<allowlisted path>" } }`.
- Older servers answer `GET /session` or `GET /global/health`. Prompts are `POST /session/{id}/prompt_async` with `{ "parts": [{ "type": "text", "text": "..." }] }`. Abort is `POST /session/{id}/abort`. The directory is the `directory` query.

Set `backends.opencode.api` to `current` or `legacy` to skip detection. If the server has a password (`OPENCODE_SERVER_PASSWORD` or `OPENCODE_PASSWORD`), set `backends.opencode.password`, `passwordFile`, or one of those environment variables. The username defaults to `opencode` and is sent as HTTP basic auth. A prompt returns when the message is queued. Read the reply with `opencode_get_messages`.

The old Cloudflare tunnel named `opencode-desktop` is not used by this server. This process calls OpenCode on loopback. Point `baseUrl` at whatever `opencode service status` prints if it is not 4096 or 28894.

Any `directory` passed to OpenCode must be inside `safety.directoryAllowlist`. An empty allowlist rejects those calls.

### Open Bot

Open Bot already has a loopback API for local scripts. No change to the [openbot](https://github.com/walladanger/openbot) repo is required. The desktop app, while at least one agent has **Local scripts** turned on, listens on `127.0.0.1` on a free port and writes three files under `<userData>/automation/`:

| File | Contents |
| --- | --- |
| `url` | `http://127.0.0.1:<port>` |
| `token` | bearer token, rotated every launch |
| `headers` | `Authorization: Bearer ...` for curl |

On Windows `<userData>` is `%APPDATA%\OpenBot`, so the folder is `%APPDATA%\OpenBot\automation`. Override it with `backends.openbot.automationDir` (a dev profile uses a different folder; Open Bot's own CLI reads `OPENBOT_AUTOMATION_DIR` for the same reason).

This server reads `url` and `token` on each call, sends `Authorization: Bearer`, and does not send an `Origin` header. Open Bot rejects any other `Host` and any request that carries `Origin`. The URL must stay on `127.0.0.1` or `localhost`; anything else is refused.

Turn Local scripts on per agent: agent settings → Permissions → Local scripts. It is off by default. If the files are missing, the tools say Open Bot is not running or Local scripts is off. That is also the message when the installed build is older than the Local scripts API (`docs/automation.md` on current `main`). Update Open Bot in that case. There is no smaller patch to add from this repo, and this repo does not modify Open Bot.

`openbot-cli.mjs` in the Open Bot install is a wrapper over the same HTTP API. The tools call the API directly so they do not need the install path. `openbot_send_message` needs the agent **id** from `openbot_list_agents`, not the display name. The message route returns `202` and a delivery id. Poll `openbot_get_delivery` for `answer` after the status is `completed`, `failed`, `interrupted`, or `cancelled`. Open Bot caps routine payloads at 4000 characters and the JSON body at 32 KiB, and it accepts at most 30 messages or routine runs per agent per hour.

### Codex

`codex mcp-server` and the `codex-mcp-server` binary have been removed. The supported way to run a task and get a result is the CLI:

```text
codex exec --json --color never --sandbox read-only --ask-for-approval never --skip-git-repo-check --output-last-message <file> -C <cwd> -
```

The prompt is written to the child process stdin (`-`), not placed on the command line. `--sandbox` defaults to `read-only` and `--ask-for-approval` defaults to `never`, which matches `codex exec`'s own non-interactive read-only default and avoids a prompt that nobody can answer. `workspace-write` is opt-in per call. `danger-full-access` is refused unless `confirm` is true. `--yolo` is never passed.

`cwd` must be an existing directory inside `safety.directoryAllowlist`. `codex_run` returns a run id immediately. `codex_status` and `codex_result` read that run. The final text is the file written by `--output-last-message`. JSONL events are also parsed for a thread id and an agent message when the file is empty. The run is killed at `safety.codexTimeoutMs` (default 30 minutes). A server restart marks a previously running record as failed; the CLI process is not reattached.

The Codex desktop app does not expose a stable task API. It talks to an experimental `codex app-server` WebSocket on a port the app chooses (a Windows bug report showed `127.0.0.1:47811`; that port is not a contract). That listener has `GET /readyz` and `GET /healthz` only as health checks. Set `backends.codex.desktopHealthUrl` if you want `codex_desktop_status` to probe one. Tasks still go through `codex exec`. Set `backends.codex.command` to the full path of `codex.exe` if it is not on PATH for the logon task.

## Safety

- Bind address defaults to `127.0.0.1`. `0.0.0.0` is rejected unless `server.allowNonLoopback` is true.
- `Host` must be in `server.allowedHosts` (default `127.0.0.1` and `localhost`). Add the tunnel hostname.
- `/mcp` requires `Authorization: Bearer <token>`. The token is `LOCAL_AGENTS_MCP_TOKEN`, or `auth.token`, or the file `auth.tokenFile`. Comparison is constant-time.
- `GET /healthz` is unauthenticated and returns `{ "ok": true }` only. It is still host-checked and is only reachable on loopback unless the tunnel publishes it behind Access.
- Codex and OpenCode directories are checked against `safety.directoryAllowlist` before any process starts or any directory is sent. An empty list rejects those calls. A path must be the allowlisted directory or a child of it. A name that merely shares a prefix is rejected.
- Pull, delete, Open Bot "new chat", accepting an Open Bot approval, and Codex `danger-full-access` require `confirm: true`.
- HTTP calls and Codex runs have timeouts. Tool text is cut at `safety.maxOutputChars` (default 100000).
- Every tool call is appended to `calls-YYYY-MM-DD.jsonl` in the log directory. Token, password, authorization, and free-text fields (`prompt`, `text`, `content`, and similar) are replaced before the line is written. The bearer token is not logged.
- Child processes are started with `windowsHide` so they do not flash a console. The foreground launcher is the one that paints a yellow window.

## Logs and the console

`logging.directory` defaults, on Windows, to `D:\DEBUGGING LOGS` when the config omits it. The example config sets that path explicitly. If the directory cannot be created, the server tries `%LOCALAPPDATA%\local-agents-mcp\logs`, then a directory under the home folder.

The logon task does not open a window. For a visible console, run `scripts\start-foreground.ps1` or `scripts\start-foreground.cmd`. Both set the window title to `Local Agents MCP` and use a yellow background with black text (`color 60` in the `.cmd` file). The Node process also sets that title, and the same colors when stdout is a console, in HTTP mode. Stdio mode does not write colors, because stdout is the MCP stream.

## Setup on the PC

Do this while logged on as the Windows user who runs Ollama, Open Bot, OpenCode, and Codex. The scheduled task runs as that user, interactive, not as SYSTEM, so it can read that user's `%APPDATA%\OpenBot\automation` files and Codex login.

### 1. Install the prerequisites

1. Install Node.js 22 LTS from https://nodejs.org and open a new PowerShell so `node` and `npm` are on PATH. The logon task stores the full path to `node.exe` from this install. If you later move Node, re-run `scripts\install.ps1`.
2. Install Ollama and leave it on port 11434. Pull any model you want the bot to use. This server will not pull one unless a tool call sets `confirm: true`.
3. Install OpenCode. Either leave `opencode serve` available on port 4096, or start the desktop/service and check the URL:

   ```powershell
   opencode service status
   ```

   If the printed URL is not `http://127.0.0.1:4096` and not `http://127.0.0.1:28894`, set `backends.opencode.baseUrl` to it. If OpenCode has a password, put it in `backends.opencode.passwordFile` (a file that contains only the password) or in the user environment variable `OPENCODE_PASSWORD`. Do not commit it.
4. Install a current Open Bot build, start it, and for each agent the bot should message: open that agent's settings, Permissions, and turn on **Local scripts**. Confirm the files exist:

   ```powershell
   Get-Content "$env:APPDATA\OpenBot\automation\url"
   ```

   You should see `http://127.0.0.1:` and a port. Do not copy the token into a chat.
5. Install the official Codex CLI and run `codex` once so it is logged in. `codex --version` must work in a new PowerShell. If the logon task will not see the same PATH, set `backends.codex.command` to the full path of `codex.exe`.

### 2. Install this server

In PowerShell, from a clone of this repo:

```powershell
powershell -NoProfile -ExecutionPolicy Bypass -File .\scripts\install.ps1
```

The script:

1. Checks that `node` is 22 or newer.
2. Runs `npm ci` and `npm run build`.
3. Creates `%APPDATA%\local-agents-mcp\`.
4. Writes a 32-byte token to `token` if that file is missing, and tightens its ACL to the current user.
5. Copies `config.example.json` to `config.json` if `config.json` is missing. An existing config is left alone.
6. Registers scheduled task `LocalAgentsMcp` at logon. The action is `wscript.exe //B` running a generated `run-hidden.vbs`, which starts `node.exe dist\index.js --http` with window style 0 (no window).

It does not print the token. Read it locally when you configure the client:

```powershell
Get-Content -Raw "$env:APPDATA\local-agents-mcp\token"
```

### 3. Edit the config before starting it for real

Open `%APPDATA%\local-agents-mcp\config.json`.

1. Replace `agents.example.com` in `server.allowedHosts` with the real tunnel hostname, or delete that entry until the tunnel exists. `127.0.0.1` and `localhost` stay.
2. Set `safety.directoryAllowlist` to the parent folders Codex and OpenCode may use. Example, with your own paths:

   ```json
   "directoryAllowlist": ["D:\\src", "D:\\notes"]
   ```

   Until this list has at least one real directory, `codex_run` and any OpenCode call that passes `directory` fail with an error that names the list. That is intentional.
3. Leave `logging.directory` as `D:\\DEBUGGING LOGS`, or change it. Strings may contain `${APPDATA}`, `${LOCALAPPDATA}`, `${USERPROFILE}`, and `${HOME}`.
4. Set `backends.opencode.passwordFile` if OpenCode requires a password.
5. Set `backends.codex.command` if `codex` is not on the PATH the logon task will have.

`${APPDATA}` in `auth.tokenFile` expands to the token file the installer wrote. You can instead set the user environment variable `LOCAL_AGENTS_MCP_TOKEN` and leave the file unused. The environment variable wins.

### 4. Start it once in a visible window

```powershell
powershell -NoProfile -ExecutionPolicy Bypass -File .\scripts\start-foreground.ps1
```

The window title is `Local Agents MCP`, the background is yellow, and the text is black. Stderr should say it is listening on `http://127.0.0.1:8787/mcp`. In another window:

```powershell
Invoke-RestMethod http://127.0.0.1:8787/healthz
$token = (Get-Content -Raw "$env:APPDATA\local-agents-mcp\token").Trim()
Invoke-RestMethod http://127.0.0.1:8787/mcp -Method Post -Headers @{
  Authorization = "Bearer $token"
  Accept = "application/json, text/event-stream"
  "Content-Type" = "application/json"
} -Body '{"jsonrpc":"2.0","id":1,"method":"tools/list","params":{}}'
```

`tools/list` may answer `400` until the client sends `initialize` first. That still proves the bearer token was accepted. A missing or wrong token is `401` with the body `unauthorized`. Use the MCP client for a full session; the test suite does that against a mock Ollama.

Stop the yellow window with Ctrl+C before relying on the logon task, so two processes do not bind port 8787.

### 5. Start it at logon, with no window

Either sign out and back in, or:

```powershell
powershell -NoProfile -ExecutionPolicy Bypass -File .\scripts\install.ps1 -Restart
```

`-Restart` stops a `node.exe` whose command line contains this repo's `dist\index.js`, then starts the scheduled task. Confirm there is no new console. `http://127.0.0.1:8787/healthz` should still return `{ "ok": true }`.

Remove the task later with `scripts\uninstall.ps1`. That leaves the config and token in place.

### 6. Publish it with Cloudflare Access

Follow [docs/cloudflare-access.md](docs/cloudflare-access.md). Short version:

1. Tunnel public hostname `agents.example.com` → HTTP `127.0.0.1:8787`.
2. Access self-hosted application on that hostname.
3. Service token, and a **Service Auth** policy that includes that token. A Google Allow policy does not authenticate a bot.
4. Add the hostname to `server.allowedHosts` and restart.
5. Give the remote client the URL and the three headers below.

### 7. Give this to the remote MCP client

```text
URL: https://agents.example.com/mcp

Headers:
  Authorization: Bearer <contents of %APPDATA%\local-agents-mcp\token>
  CF-Access-Client-Id: <Access service token client id>
  CF-Access-Client-Secret: <Access service token client secret>
```

Transport: Streamable HTTP. The client must send all three headers on every request, including the GET that holds the SSE stream.

For a client on the PC that spawns a process instead of dialing HTTP:

```text
command: node
args: ["<repo>\\dist\\index.js", "--stdio", "--config", "%APPDATA%\\local-agents-mcp\\config.json"]
```

Stdio still requires the token to be configured, because the process will not start without one. The token is not read from stdin.

## Config reference

See [config.example.json](config.example.json). Unknown keys are rejected so a typo is not ignored.

| Field | Default | Role |
| --- | --- | --- |
| `server.host` | `127.0.0.1` | Bind address. Non-loopback is refused unless `allowNonLoopback` is true |
| `server.port` | `8787` | `0` chooses a free port (used by tests) |
| `server.allowedHosts` | `127.0.0.1`, `localhost` | Hostnames allowed in the `Host` header, without a port |
| `auth.tokenFile` | `%APPDATA%\local-agents-mcp\token` when unset | Bearer token file. `LOCAL_AGENTS_MCP_TOKEN` overrides it |
| `logging.directory` | `D:\DEBUGGING LOGS` on Windows when unset | Call log and Codex run records. Falls back if it cannot be created |
| `safety.directoryAllowlist` | empty | Codex `cwd` and OpenCode `directory` must be inside one of these |
| `safety.maxOutputChars` | `100000` | Tool result cap |
| `safety.requestTimeoutMs` | `120000` | Ollama, OpenCode, and Open Bot HTTP timeout |
| `safety.codexTimeoutMs` | `1800000` | Kills a Codex run |
| `safety.maxToolWaitMs` | `25000` | Cap for `openbot_send_message` `waitMs` |
| `safety.maxConcurrentCodex` | `2` | Parallel `codex exec` processes |
| `backends.ollama.pullTimeoutMs` | `600000` | Ollama may keep downloading after this returns |
| `backends.opencode.api` | `auto` | `auto`, `current`, or `legacy` |
| `backends.opencode.fallbackBaseUrls` | `http://127.0.0.1:28894` | Tried only when the primary URL refuses a connection |
| `backends.openbot.automationDir` | `%APPDATA%\OpenBot\automation` | Where `url` and `token` are read |
| `backends.codex.defaultSandbox` | `read-only` | `read-only`, `workspace-write`, or `danger-full-access` |
| `backends.codex.defaultApproval` | `never` | `never` or `on-request` |
| `backends.codex.desktopHealthUrl` | unset | Optional `http://127.0.0.1:<port>/readyz` probe |

Turn a backend off with `"enabled": false`. The tools remain registered and explain that it is disabled.

## Develop and test

Linux CI runs the tests with mocked HTTP servers and a fake `codex` spawn. It does not need Ollama, OpenCode, Open Bot, Codex, or Windows.

```bash
npm ci
npm test
npm run typecheck
npm run build
node dist/index.js --http --config /path/to/config.json
```

Node 22 or newer. Tests live in `test/` and use `node:test`.

## What was not run on the real PC

The implementation was checked against the published Ollama HTTP API, the current OpenCode HTTP API and the older `/session` routes, Open Bot's `docs/automation.md` and `automation-server.ts` on `main`, and the current Codex CLI docs (`codex exec`, and the removal of `codex mcp-server`). Tests cover auth, the host check, confirm flags, the allowlist, log redaction, both OpenCode shapes, the Open Bot file handshake, and `codex exec` argument construction.

These still have to be confirmed on the machine:

- Ollama is actually on port 11434 and the installed build accepts `DELETE /api/delete` and `POST /api/pull` with `stream: false`.
- Which OpenCode is installed (`opencode serve` on 4096, the Windows service on 28894, or another port from `opencode service status`), and whether `POST /api/session` accepts `location.directory` on that build. If create-session returns 400, the error text includes the response body. Set `backends.opencode.api` if detection picks the wrong shape.
- Open Bot on the PC writes `%APPDATA%\OpenBot\automation\url` after Local scripts is enabled. An older installed build will not.
- `codex --version` and `codex exec --json --output-last-message` succeed with the logged-in account. Event JSON varies by CLI version; the final message is taken from the output file first.
- The Codex desktop app's app-server port, if you want the health probe. It is not required for `codex_run`.
- The scheduled task starts at logon with no console flash, the yellow foreground window looks right, and `D:\DEBUGGING LOGS` is the folder you want.
- Cloudflare Access Service Auth forwards `Authorization` and the public `Host` is listed in `allowedHosts`.

## Troubleshooting

| What you see | What it means |
| --- | --- |
| `401` and body `unauthorized` | The bearer token does not match `token` or `LOCAL_AGENTS_MCP_TOKEN` |
| `403` and body `forbidden host` | `Host` is not in `server.allowedHosts`. Add the tunnel hostname |
| HTML or a Google login from the public URL | Access is not accepting the service token. The policy action must be Service Auth |
| `Ollama is not running` | The Ollama app is quit, or `baseUrl` is wrong |
| OpenCode tried 4096 and 28894 | Nothing is listening. Start OpenCode or set `baseUrl` from `opencode service status` |
| OpenCode `401` | Set the server password. Username stays `opencode` unless you changed it |
| Open Bot files not found | The app is quit, or Local scripts is off for every agent, or this is a build from before that API |
| Open Bot `401` | The app restarted and rotated the token. Call the tool again; the file is re-read each time |
| Open Bot `403` | Local scripts is off for that agent, or the request did not go to `127.0.0.1` |
| `No working directories are allowed` | Fill `safety.directoryAllowlist` and restart |
| `Codex CLI was not found` | Install Codex or set `backends.codex.command` to the full path. The logon task does not use an interactive PATH |
| Port 8787 already in use | A yellow debug window and the scheduled task are both running. Stop one |
