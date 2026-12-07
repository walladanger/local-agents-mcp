# Cloudflare Tunnel and Access for local-agents-mcp

The MCP server listens on `127.0.0.1:8787`. A remote client never connects to that port directly. Cloudflare Tunnel opens an outbound connection from the PC to Cloudflare, and Cloudflare Access checks a service token before the request reaches the PC.

This is a different hostname from the old `opencode-desktop` tunnel. Leave that tunnel alone if OpenCode still uses it. This server talks to OpenCode on localhost. Only the MCP port is published.

Grok Bot, and any other non-browser MCP client, cannot complete a Google login prompt. Protect the hostname with an Access **service token**. A Google login policy can sit beside it for a browser check of `/healthz`, but the bot uses the service token.

## 1. Confirm the origin

On the PC, after `scripts\install.ps1`:

```powershell
Invoke-RestMethod http://127.0.0.1:8787/healthz
```

Expect `{ "ok": true }`. This path does not require the MCP bearer token. It also returns nothing about the tools or the token.

A request to `/mcp` without `Authorization: Bearer ...` returns `401`.

## 2. Create the tunnel hostname

In the Cloudflare dashboard, Zero Trust → Networks → Tunnels, open the tunnel that already runs on this PC (or create one and install `cloudflared` as a Windows service). Add a public hostname:

| Field | Value |
| --- | --- |
| Subdomain / domain | the hostname you want, for example `agents.example.com` |
| Path | leave empty |
| Type | HTTP |
| URL | `127.0.0.1:8787` |

Do not use `https://` for the origin. The server speaks plain HTTP on loopback. Cloudflare terminates TLS at the edge.

The same route in a tunnel configuration file:

```yaml
ingress:
  - hostname: agents.example.com
    service: http://127.0.0.1:8787
  - service: http_status:404
```

Restart `cloudflared` after editing a local config file. A route added in the dashboard is picked up by a remotely managed tunnel without a file edit.

`cloudflared` must run as the same Windows user that will be logged on, or as a service that can reach `127.0.0.1:8787`. The MCP process binds only that loopback address.

## 3. Create an Access application

Zero Trust → Access → Applications → Add an application → Self-hosted.

| Field | Value |
| --- | --- |
| Application name | Local agents MCP |
| Session duration | whatever you use for other apps; service tokens do not use the browser session |
| Subdomain | `agents` (or the hostname you chose) |
| Domain | your zone |
| Path | leave empty so both `/mcp` and `/healthz` are covered |

Identity providers: keep Google if you want to open `/healthz` in a browser. The MCP client will not use it.

## 4. Create a service token

Access → Service Auth → Service Tokens → Create Service Token.

Name it `grok-bot` or similar. Copy both values when they are shown. Cloudflare does not show the secret again.

- Client ID → `CF-Access-Client-Id`
- Client Secret → `CF-Access-Client-Secret`

Store them in the password manager you use for the bot. Do not put them in this git repo, in `config.json`, or in the MCP call logs.

## 5. Allow the service token

On the application, add a policy above any Google policy:

| Field | Value |
| --- | --- |
| Policy name | MCP service token |
| Action | Service Auth |
| Include rule | Service Token → the token you just created |

Service Auth is not the same as Allow. Service Auth tells Access to accept the `CF-Access-Client-Id` and `CF-Access-Client-Secret` headers and forward the original request, including the MCP `Authorization` header.

If the only policy is "Allow Google login", the bot receives Cloudflare's HTML login page and the MCP session fails.

Optional second policy: Allow your Google account, so a browser can open `https://agents.example.com/healthz`. Leave it below the service-token policy.

## 6. Tell the MCP server the public hostname

Edit `%APPDATA%\local-agents-mcp\config.json` and set `server.allowedHosts` to include the hostname **without** a scheme or port:

```json
"allowedHosts": ["127.0.0.1", "localhost", "agents.example.com"]
```

Restart the server (sign out and back in, or `powershell -File scripts\install.ps1 -Restart`). A request whose `Host` header is not on this list is rejected with `403` before the bearer token is checked. That blocks DNS rebinding. The tunnel preserves the public `Host`, so the hostname has to be listed.

## 7. Headers and URL for the remote client

Give Grok Bot, or any Streamable HTTP MCP client, exactly this:

```text
URL: https://agents.example.com/mcp

Headers:
  Authorization: Bearer <the one line in %APPDATA%\local-agents-mcp\token>
  CF-Access-Client-Id: <service token client id>
  CF-Access-Client-Secret: <service token client secret>
```

There is no trailing slash required. `/mcp/` is also accepted. Do not point the client at port 8787 or at the OpenCode port. Do not send the OpenCode basic-auth password or the Open Bot automation token. Those stay on the PC.

From the PC, the same check through the tunnel:

```powershell
$token = (Get-Content -Raw "$env:APPDATA\local-agents-mcp\token").Trim()
$headers = @{
  Authorization = "Bearer $token"
  "CF-Access-Client-Id" = "<client id>"
  "CF-Access-Client-Secret" = "<client secret>"
  Accept = "application/json, text/event-stream"
  "Content-Type" = "application/json"
}
$body = '{"jsonrpc":"2.0","id":1,"method":"initialize","params":{"protocolVersion":"2025-03-26","capabilities":{},"clientInfo":{"name":"curl","version":"0"}}}'
Invoke-WebRequest -Method Post -Uri "https://agents.example.com/mcp" -Headers $headers -Body $body
```

A `200` with JSON, or an SSE body that contains `"serverInfo"`, means Access, the tunnel, the bearer token, and the MCP handler all agreed. `302` or HTML means Access is still asking for Google login. `401` from a tiny plain-text body means the bearer token is wrong. `403` with `forbidden host` means `allowedHosts` does not include the hostname.

## 8. What not to publish

- Do not add a public DNS record that points at the PC's home IP.
- Do not set `server.allowNonLoopback` to true to "skip the tunnel".
- Do not put the bearer token or the Access secret in the cloudflared ingress file.
- Do not disable Access because the tunnel is already HTTPS. Anyone who learns the hostname could call the tools.
