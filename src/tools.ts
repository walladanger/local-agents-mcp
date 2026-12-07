import { McpServer } from "@modelcontextprotocol/server";
import type { ZodType } from "zod";
import { z } from "zod";

import type { AppContext } from "./context.js";
import { toolError, toolJson } from "./text.js";

const INSTRUCTIONS = [
  "This server runs on one Windows PC and drives the local apps on that machine.",
  "Ollama is the local model server (default http://127.0.0.1:11434).",
  "OpenCode is the coding agent's HTTP API. A prompt is queued; read the reply with opencode_get_messages and stop a run with opencode_abort.",
  "Open Bot is the desktop app. An agent is reachable only when Local scripts is enabled for it. openbot_send_message queues a message; poll openbot_get_delivery.",
  "Codex runs the official CLI (`codex exec`), not the removed `codex mcp-server`. The default sandbox is read-only. codex_run returns immediately with an id; use codex_status and codex_result for long runs.",
  "Working directories for Codex and OpenCode must be on safety.directoryAllowlist.",
  "Pulling or deleting an Ollama model, accepting an Open Bot approval, clearing an Open Bot chat, and Codex danger-full-access all require confirm: true.",
  "If a tool says an app is not running, report that. Do not invent a retry loop.",
].join(" ");

export function createMcpServer(context: AppContext): McpServer {
  const server = new McpServer(
    { name: "local-agents-mcp", version: context.version },
    { instructions: INSTRUCTIONS },
  );
  registerTools(server, context);
  return server;
}

function registerTools(server: McpServer, context: AppContext): void {
  const max = context.config.safety.maxOutputChars;
  const bind = <T>(
    name: string,
    description: string,
    inputSchema: ZodType<T>,
    fn: (args: T) => Promise<unknown>,
    annotations?: { readOnlyHint?: boolean; destructiveHint?: boolean; idempotentHint?: boolean },
  ) => {
    server.registerTool(
      name,
      { title: name, description, inputSchema, annotations },
      async (args) => {
        const started = Date.now();
        try {
          const value = await fn(args);
          const result = toolJson(value, max);
          context.logger.call({
            tool: name,
            args,
            ok: true,
            durationMs: Date.now() - started,
            resultChars: result.content[0].text.length,
          });
          return result;
        } catch (error) {
          const message = error instanceof Error ? error.message : String(error);
          context.logger.call({
            tool: name,
            args,
            ok: false,
            durationMs: Date.now() - started,
            error: message,
          });
          return toolError(message, max);
        }
      },
    );
  };

  bind(
    "local_agents_status",
    "Check every backend: whether it is enabled, and whether its app is accepting connections. Disabled backends are reported, not called.",
    z.object({}),
    async () => ({
      ollama: await safeStatus(context.config.backends.ollama.enabled, () => context.ollama.status()),
      opencode: await safeStatus(context.config.backends.opencode.enabled, () => context.opencode.status()),
      openbot: await safeStatus(context.config.backends.openbot.enabled, () => context.openbot.status()),
      codex: await safeStatus(context.config.backends.codex.enabled, () => context.codex.status()),
    }),
    { readOnlyHint: true },
  );

  bind(
    "ollama_list_models",
    "List models installed in local Ollama (GET /api/tags).",
    z.object({}),
    () => context.ollama.listModels(),
    { readOnlyHint: true },
  );
  bind(
    "ollama_ps",
    "List models currently loaded in Ollama memory, including VRAM use (GET /api/ps).",
    z.object({}),
    () => context.ollama.ps(),
    { readOnlyHint: true },
  );
  bind(
    "ollama_show",
    "Show details for one installed Ollama model (POST /api/show). This does not pull or delete anything.",
    z.object({ model: z.string().min(1).describe("Model name, for example gemma2:9b") }),
    ({ model }) => context.ollama.show(model),
    { readOnlyHint: true },
  );
  bind(
    "ollama_chat",
    "Generate one non-streaming chat reply from a local Ollama model (POST /api/chat with stream false).",
    z.object({
      model: z.string().min(1),
      messages: z
        .array(
          z.object({
            role: z.enum(["system", "user", "assistant"]),
            content: z.string(),
          }),
        )
        .min(1),
      temperature: z.number().min(0).max(2).optional(),
    }),
    ({ model, messages, temperature }) => context.ollama.chat(model, messages, temperature),
  );
  bind(
    "ollama_pull",
    "Download an Ollama model (POST /api/pull, stream false). Does nothing unless confirm is true. A pull can take several minutes and may keep running inside Ollama if this call times out.",
    z.object({
      model: z.string().min(1),
      confirm: z.boolean().optional().describe("Must be true to pull the model"),
    }),
    ({ model, confirm }) => context.ollama.pull(model, confirm),
  );
  bind(
    "ollama_delete",
    "Delete an installed Ollama model and its files (DELETE /api/delete). Does nothing unless confirm is true.",
    z.object({
      model: z.string().min(1),
      confirm: z.boolean().optional().describe("Must be true to delete the model"),
    }),
    ({ model, confirm }) => context.ollama.delete(model, confirm),
    { destructiveHint: true },
  );

  bind(
    "opencode_list_sessions",
    "List OpenCode sessions. Pass directory only when it is on the allowlist; omit it to use the server's current project.",
    z.object({
      directory: z.string().min(1).optional(),
      limit: z.number().int().positive().max(100).optional(),
    }),
    (args) => context.opencode.listSessions(args),
    { readOnlyHint: true },
  );
  bind(
    "opencode_prompt",
    "Queue a user message in an OpenCode session and start the agent. Omit sessionId to create a session first. The call returns when the message is queued, not when the agent finishes. directory, when set, must be on the allowlist.",
    z.object({
      text: z.string().min(1),
      sessionId: z.string().min(1).optional(),
      directory: z.string().min(1).optional(),
      title: z.string().min(1).max(80).optional(),
    }),
    (args) => context.opencode.prompt(args),
  );
  bind(
    "opencode_get_messages",
    "Read messages already stored for an OpenCode session. Assistant text is extracted when the server includes it.",
    z.object({
      sessionId: z.string().min(1),
      limit: z.number().int().positive().max(100).optional(),
    }),
    (args) => context.opencode.getMessages(args),
    { readOnlyHint: true },
  );
  bind(
    "opencode_abort",
    "Stop the OpenCode agent for a session. Current servers use POST /api/session/{id}/interrupt. Older servers use POST /session/{id}/abort.",
    z.object({ sessionId: z.string().min(1) }),
    ({ sessionId }) => context.opencode.abort(sessionId),
  );

  bind(
    "openbot_list_agents",
    "List Open Bot agents that have Local scripts turned on, including their routines. Reads the automation URL and token Open Bot writes under its user-data automation folder.",
    z.object({}),
    () => context.openbot.listAgents(),
    { readOnlyHint: true },
  );
  bind(
    "openbot_send_message",
    "Send a chat message to an Open Bot agent (POST /v1/agents/{id}/messages). Returns when the message is queued. Set waitMs to poll the delivery until it ends or the wait cap is reached. clientMessageId is an idempotency key; omit it to send a new message.",
    z.object({
      agentId: z.string().min(1).describe("Agent id from openbot_list_agents. A name is not accepted by the HTTP API."),
      text: z.string().min(1).max(24_000),
      clientMessageId: z.string().min(1).max(128).optional(),
      waitMs: z.number().int().min(0).max(120_000).optional(),
    }),
    async ({ agentId, text, clientMessageId, waitMs }) =>
      context.openbot.sendMessage({
        agentId,
        text,
        clientMessageId,
        waitMs: clampWait(waitMs, context.config.safety.maxToolWaitMs),
      }),
  );
  bind(
    "openbot_get_delivery",
    "Read one Open Bot message delivery, including the answer once the delivery has ended (GET /v1/agents/{id}/deliveries/{deliveryId}).",
    z.object({ agentId: z.string().min(1), deliveryId: z.string().min(1) }),
    ({ agentId, deliveryId }) => context.openbot.getDelivery(agentId, deliveryId),
    { readOnlyHint: true },
  );
  bind(
    "openbot_pending",
    "List questions and approvals waiting on a person for an Open Bot agent (GET /v1/agents/{id}/pending). Secret questions and browser takeovers must be finished in the Open Bot window.",
    z.object({ agentId: z.string().min(1) }),
    ({ agentId }) => context.openbot.pending(agentId),
    { readOnlyHint: true },
  );
  bind(
    "openbot_answer_prompt",
    "Answer a pending Open Bot question (POST .../prompts/{requestId}/answer). answers maps each question id to an array of strings.",
    z.object({
      agentId: z.string().min(1),
      requestId: z.string().min(1),
      answers: z.record(z.string(), z.array(z.string())),
    }),
    (args) => context.openbot.answerPrompt(args),
  );
  bind(
    "openbot_respond_approval",
    "Accept or decline a pending Open Bot approval. Accepting runs the command the agent asked for and does nothing unless confirm is true. Declining does not need confirm.",
    z.object({
      agentId: z.string().min(1),
      requestId: z.string().min(1),
      decision: z.enum(["accept", "decline"]),
      confirm: z.boolean().optional(),
    }),
    (args) => context.openbot.respondApproval(args),
  );
  bind(
    "openbot_run_routine",
    "Run an Open Bot routine (POST /v1/agents/{id}/routines/{routineId}/run). payload is data for the agent, capped by Open Bot at 4000 characters.",
    z.object({
      agentId: z.string().min(1),
      routineId: z.string().min(1),
      payload: z.string().max(4_000).optional(),
      waitId: z.string().min(1).max(128).optional(),
    }),
    (args) => context.openbot.runRoutine(args),
  );
  bind(
    "openbot_new_chat",
    "Start a new Open Bot chat for an agent, the same as New chat in the app. The agent forgets the conversation. Does nothing unless confirm is true.",
    z.object({
      agentId: z.string().min(1),
      confirm: z.boolean().optional(),
    }),
    ({ agentId, confirm }) => context.openbot.newChat(agentId, confirm),
    { destructiveHint: true },
  );

  bind(
    "codex_run",
    "Start a Codex CLI task with `codex exec --json` and return a run id without waiting for the model to finish. cwd must be on the allowlist. sandbox defaults to read-only and approval defaults to never. danger-full-access does nothing unless confirm is true. The prompt is sent on stdin.",
    z.object({
      prompt: z.string().min(1),
      cwd: z.string().min(1).describe("Working directory. Must be inside safety.directoryAllowlist."),
      sandbox: z.enum(["read-only", "workspace-write", "danger-full-access"]).optional(),
      approval: z.enum(["never", "on-request"]).optional(),
      confirm: z.boolean().optional().describe("Must be true when sandbox is danger-full-access"),
    }),
    (args) => Promise.resolve(context.codex.start(args)),
  );
  bind(
    "codex_status",
    "Read the status of a Codex run started by codex_run, including a short output tail and the thread id when Codex printed one.",
    z.object({ runId: z.string().min(1) }),
    ({ runId }) => Promise.resolve(context.codex.get(runId)),
    { readOnlyHint: true },
  );
  bind(
    "codex_result",
    "Read the final message of a Codex run. If the run is still going, the result says so and does not invent a final answer.",
    z.object({ runId: z.string().min(1) }),
    ({ runId }) => Promise.resolve(context.codex.result(runId)),
    { readOnlyHint: true },
  );
  bind(
    "codex_cancel",
    "Stop a running Codex CLI process started by this server.",
    z.object({ runId: z.string().min(1) }),
    ({ runId }) => Promise.resolve(context.codex.cancel(runId)),
    { destructiveHint: true },
  );
  bind(
    "codex_desktop_status",
    "Probe the Codex desktop app's local app-server health URL when backends.codex.desktopHealthUrl is set. This does not run a task. The desktop app does not expose a stable task API; use codex_run.",
    z.object({}),
    () => context.codex.desktopStatus(),
    { readOnlyHint: true },
  );
}

async function safeStatus(enabled: boolean, probe: () => Promise<unknown>): Promise<Record<string, unknown>> {
  if (!enabled) return { enabled: false, running: false, error: "Disabled in config." };
  try {
    const value = await probe();
    const record = value && typeof value === "object" ? (value as Record<string, unknown>) : { result: value };
    return { enabled: true, ...record };
  } catch (error) {
    return { enabled: true, running: false, error: error instanceof Error ? error.message : String(error) };
  }
}

function clampWait(requested: number | undefined, max: number): number | undefined {
  if (requested === undefined || requested <= 0) return undefined;
  return Math.min(requested, max);
}
