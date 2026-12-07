import { createServer, type IncomingMessage, type ServerResponse } from "node:http";

import { toNodeHandler } from "@modelcontextprotocol/node";
import { createMcpHandler } from "@modelcontextprotocol/server";

import { bearerMatches, headerValue, hostAllowed } from "./auth.js";
import type { AppContext } from "./context.js";
import { createMcpServer } from "./tools.js";

export interface ListeningServer {
  url: string;
  port: number;
  close(): Promise<void>;
}

export function startHttpServer(context: AppContext): Promise<ListeningServer> {
  const handle = toNodeHandler(createMcpHandler(() => createMcpServer(context)), {
    onerror(error) {
      context.logger.call({ tool: "mcp", args: {}, ok: false, durationMs: 0, error: error.message });
    },
  });
  const server = createServer((request, response) => {
    void route(context, handle, request, response);
  });
  const { host, port } = context.config.server;
  return new Promise((resolve, reject) => {
    server.once("error", reject);
    server.listen(port, host, () => {
      const address = server.address();
      const boundPort = typeof address === "object" && address ? address.port : port;
      resolve({
        url: `http://${host}:${boundPort}/mcp`,
        port: boundPort,
        close: () =>
          new Promise<void>((closeResolve, closeReject) => {
            server.closeAllConnections();
            server.close((error) => (error ? closeReject(error) : closeResolve()));
          }),
      });
    });
  });
}

async function route(
  context: AppContext,
  handle: (request: IncomingMessage, response: ServerResponse) => Promise<void>,
  request: IncomingMessage,
  response: ServerResponse,
): Promise<void> {
  try {
    if (!hostAllowed(headerValue(request.headers.host), context.config.server.allowedHosts)) {
      write(response, 403, "text/plain", "forbidden host");
      return;
    }
    const pathname = new URL(request.url ?? "/", "http://127.0.0.1").pathname;
    if (request.method === "GET" && (pathname === "/healthz" || pathname === "/health")) {
      write(response, 200, "application/json", JSON.stringify({ ok: true }));
      return;
    }
    if (pathname !== "/mcp" && pathname !== "/mcp/" && pathname !== "/") {
      write(response, 404, "text/plain", "not found");
      return;
    }
    if (!bearerMatches(headerValue(request.headers.authorization), context.config.auth.token)) {
      response.writeHead(401, { "content-type": "text/plain", "www-authenticate": "Bearer", "cache-control": "no-store" });
      response.end("unauthorized");
      return;
    }
    await handle(request, response);
  } catch (error) {
    const message = error instanceof Error ? error.message : String(error);
    context.logger.call({ tool: "http", args: {}, ok: false, durationMs: 0, error: message });
    if (!response.headersSent) write(response, 500, "text/plain", "internal error");
  }
}

function write(response: ServerResponse, status: number, contentType: string, body: string): void {
  response.writeHead(status, { "content-type": contentType, "cache-control": "no-store" });
  response.end(body);
}
