/**
 * VibeCliExecutor — routes completions through the official Mistral Vibe CLI
 * (`vibe-acp`) over ACP (Agent Client Protocol, JSON-RPC 2.0 on stdio).
 *
 * Why ACP and not `vibe -p`: a fresh headless process costs ~9.5 s of startup
 * before the first upstream call (measured, fake-upstream). One long-lived
 * `vibe-acp` costs ~6.5 s once, and a warm session answers in ~0.15 s of local
 * overhead. So the process is spawned lazily, kept while it has traffic, and
 * conversations reuse their ACP session (only new messages are sent). When
 * idle it is stopped to release memory and respawned on the next request.
 *
 * Tool model (Vibe 3.2.1): the harness exposes a fixed built-in tool set;
 * client tools are reachable only through `run_typescript`, which executes
 * TypeScript whose `tools.<group>.<fn>(args)` calls MCP tools. This executor
 * therefore:
 *   1. hosts an in-process streamable-HTTP MCP server (one tool per client tool),
 *   2. registers it in `session/new` as MCP server `r9` (so `tools.mcp_r9.<fn>`),
 *   3. instructs the model (in the system block of the prompt) to emit
 *      `run_typescript` with `tools.mcp_r9.<fn>(<args>)` when a client tool is needed,
 *   4. captures the `tools/call` from the MCP server (exact name + args),
 *      cancels the harness turn, and returns an OpenAI `tool_calls` turn.
 *
 * Host access is gated: sessions run in ACP mode `ask`, and permission requests
 * are approved only for `run_typescript` / `search_tool_functions` / our own
 * MCP connector. Vibe's own tools are not offered at all (`HARNESS_ENV`); the
 * permission gate stays as the second line for harnesses that ignore it.
 *
 * Auth: noAuth — the subprocess inherits the user's environment and uses the
 * credentials stored by `vibe` (API key in the OS keyring, or OIDC).
 */

import { spawn } from "node:child_process";
import crypto from "node:crypto";
import fs from "node:fs";
import http from "node:http";
import os from "node:os";
import path from "node:path";
import { BaseExecutor } from "./base.js";
import { CAVEMAN_PROMPTS } from "../rtk/cavemanPrompts.js";
import { PONYTAIL_PROMPTS } from "../rtk/ponytailPrompt.js";

const MCP_SERVER_NAME = "r9";
const MCP_GROUP = `mcp_${MCP_SERVER_NAME}`;
const INIT_TIMEOUT_MS = 60_000;
const TURN_TIMEOUT_MS = 600_000;
const MAX_SESSIONS = 32;
// A thinking turn can stay silent on the wire for minutes (p99 245 s observed
// on a real agent workload). Client HTTP stacks and proxies drop an idle SSE
// connection, and the outer 360 s stall watchdog cannot tell a live thinking
// turn from a dead upstream. A cheap role-only frame keeps the wire active and
// resets the stall timer; it carries no content and never touches usage.
const KEEPALIVE_MS = Number(process.env.VIBE_KEEPALIVE_MS) || 15_000;
// Must carry `role` (or another valuable field): the passthrough normalizer
// drops empty deltas and raw SSE comments before they reach the client.
export const KEEPALIVE_DELTA = { role: "assistant" };

/** Exported for tests: interval that emits a keepalive frame; returns stop(). */
export function startKeepalive(emit, intervalMs = KEEPALIVE_MS) {
  const timer = setInterval(emit, intervalMs);
  timer.unref?.();
  return () => clearInterval(timer);
}
// Windows does not return freed heap to the OS, so an idle child keeps its
// high-water RSS (~150 MB base + ~7 MB/session). Stop it after this much
// silence (no turn, no pending RPC) and respawn lazily on the next request.
const ACP_IDLE_STOP_MS = Number(process.env.VIBE_ACP_IDLE_MS) || 30 * 60_000;
const IDLE_SWEEP_INTERVAL_MS = 60_000;
// Test-only knob: treat every tools turn as a builtin bypass so the retry
// ladder and its terminal error can be exercised on staging without waiting
// for a model that happens to drift off the connector.
const FORCE_BYPASS = /^(1|true)$/i.test(process.env.VIBE_FORCE_BYPASS || "");

/**
 * Settings for the child we spawn, as Vibe's `VIBE_<option>` overrides, so the
 * user's own `vibe` keeps its config. `enabled_tools` is an allowlist: builtins
 * run on the gateway host, never on the client's machine, so only the client's
 * tools are offered, also when a later Vibe adds new builtins. The rest drops
 * prompt sections that describe features a gateway turn cannot use (measured on
 * 3.2.9: 17.0k → 5.6k prompt tokens for a small tools turn).
 */
export const HARNESS_ENV = {
  VIBE_ENABLED_TOOLS: JSON.stringify([`${MCP_SERVER_NAME}_*`]),
  VIBE_DISABLED_SKILLS: JSON.stringify(["*"]),
  VIBE_ENABLE_CONNECTORS: "false",
  VIBE_ENABLE_SUBAGENTS: "false",
  VIBE_ENABLE_BACKGROUND_PROCESSES: "false",
  VIBE_INCLUDE_PROJECT_CONTEXT: "false",
  VIBE_EXPERIMENTAL_MINIMAL_HARNESS_PROMPT: "true",
};
// A relayed tool call cancels the harness turn, and the cancelled result carries
// the real token usage (62–75 ms later on 3.2.9). Wait this long, then estimate.
const CANCELLED_USAGE_WAIT_MS = 1_000;

// ─── Binary discovery ────────────────────────────────────────────────────────

export function resolveVibeBin() {
  const envBin = process.env.VIBE_ACP_BIN?.trim();
  if (envBin) return envBin;
  const isWin = process.platform === "win32";
  const home = os.homedir();
  const candidates = isWin
    ? [
      path.join(process.env.APPDATA || path.join(home, "AppData", "Roaming"), "uv", "tools", "mistral-vibe", "Scripts", "vibe-acp.exe"),
      path.join(home, ".local", "bin", "vibe-acp.exe"),
    ]
    : [
      path.join(home, ".local", "bin", "vibe-acp"),
      path.join(home, ".local", "share", "uv", "tools", "mistral-vibe", "bin", "vibe-acp"),
      "/usr/local/bin/vibe-acp",
    ];
  for (const candidate of candidates) {
    try {
      if (fs.existsSync(candidate)) return candidate;
    } catch {
      /* ignore */
    }
  }
  return isWin ? "vibe-acp.exe" : "vibe-acp";
}

// ─── Prompt building ─────────────────────────────────────────────────────────

// ACP carries images as inline base64 blocks next to the text; the harness
// rejects more than 8 per prompt and anything but these types.
const MAX_PROMPT_IMAGES = 8;
const IMAGE_MIME = new Set(["image/png", "image/jpeg", "image/gif", "image/webp"]);

function parseImageDataUrl(p) {
  const url = typeof p?.image_url === "string" ? p.image_url : p?.image_url?.url;
  const match = /^data:([^;,]+);base64,(.+)$/s.exec(String(url || ""));
  if (!match) return null;
  return { mime: match[1].toLowerCase(), data: match[2] };
}

function imageDigest(data) {
  return crypto.createHash("sha1").update(data).digest("hex").slice(0, 12);
}

function contentToText(m) {
  if (typeof m?.content === "string") return m.content;
  if (!Array.isArray(m?.content)) return "";
  let text = "";
  for (const p of m.content) {
    if (!p || typeof p !== "object") continue;
    if (p.type === "text") text += String(p.text || "");
    // The harness receives images as attachments beside the joined text, so
    // leave a positional marker. The digest keeps different images distinct in
    // the conversation identity (same words + different picture = other chat).
    else if (p.type === "image_url") {
      const img = parseImageDataUrl(p);
      text += `\n[Image ${img ? imageDigest(img.data) : "unparsed"} attached]\n`;
    } else if (p.type === "tool_use") {
      text += `\n[Tool call ${p.name} id=${p.id}]\n${JSON.stringify(p.input ?? {})}\n`;
    } else if (p.type === "tool_result") {
      const c = typeof p.content === "string" ? p.content : JSON.stringify(p.content ?? "");
      text += `\n[Tool result id=${p.tool_use_id}]\n${c}\n`;
    }
  }
  return text;
}

/**
 * OpenAI `image_url` parts → ACP image blocks. Only base64 data URIs are
 * accepted: ACP needs inline bytes, and fetching user-supplied URLs from the
 * gateway would turn the provider into an SSRF proxy. Bad input fails loudly
 * here instead of answering as if no image had been attached.
 */
export function collectImageBlocks(messages, { max = MAX_PROMPT_IMAGES } = {}) {
  const blocks = [];
  for (const m of messages) {
    if (!Array.isArray(m?.content)) continue;
    for (const p of m.content) {
      if (!p || typeof p !== "object" || p.type !== "image_url") continue;
      const img = parseImageDataUrl(p);
      if (!img) {
        throw new Error("vibe-cli: image_url must be a base64 data URI; remote image URLs are not supported");
      }
      if (!IMAGE_MIME.has(img.mime)) {
        throw new Error(`vibe-cli: unsupported image type ${img.mime} (allowed: png, jpeg, gif, webp)`);
      }
      blocks.push({ type: "image", data: img.data, mimeType: img.mime });
    }
  }
  // The harness rejects the whole turn past its cap; keep the newest images.
  if (blocks.length > max) return blocks.slice(blocks.length - max);
  return blocks;
}

/** One message → `[Role]` block. Assistant tool_calls become textual call blocks. */
export function messageToBlock(m) {
  const role = String(m?.role || "user");
  let text = contentToText(m);
  if (role === "assistant" && Array.isArray(m.tool_calls) && m.tool_calls.length) {
    const parts = m.tool_calls.map((tc) => {
      const name = tc.function?.name || tc.name || "tool";
      const args = tc.function?.arguments ?? tc.arguments ?? {};
      const argStr = typeof args === "string" ? args : JSON.stringify(args);
      return `[Tool call ${name} id=${tc.id}]\n${argStr}`;
    });
    text = [text, ...parts].filter(Boolean).join("\n\n");
  }
  if (role === "tool") {
    const c = typeof m.content === "string" ? m.content : JSON.stringify(m.content ?? "");
    text = `[Tool result id=${m.tool_call_id || ""}]\n${c}`;
  }
  if (!text.trim()) return null;
  const label = role === "system" ? "System" : role === "assistant" ? "Assistant" : role === "tool" ? "Tool" : "User";
  return `[${label}]\n${text}`;
}

/** Whole transcript as a single prompt (used to open a fresh ACP session). */
export function buildPromptText(messages) {
  return messages.map(messageToBlock).filter(Boolean).join("\n\n") || "(empty)";
}

/**
 * Continuations only append the new messages, so the rules from the first turn
 * drift back in a long conversation. Restate the connector contract (without
 * the tool schemas, which the harness already holds) on every continuation.
 */
export function buildConnectorReminder(tools) {
  const names = (tools || []).filter((t) => toolName(t)).map((t) => toolName(t));
  if (!names.length) return "";
  return [
    `[System] The client's tools are exposed as the connector ${MCP_GROUP}. Call one only through run_typescript, exactly once:`,
    "async function main() {",
    `  return await tools.${MCP_GROUP}.<toolName>(<arguments as a JSON object literal>);`,
    "}",
    `Client tools: ${names.join(", ")}. Never use bash, read_file, write_file, edit, skill or subagents.`,
  ].join("\n");
}

/**
 * New messages of a continuation, as prompt blocks. Assistant messages are
 * skipped: the harness session already produced them.
 */
export function buildDeltaPromptText(newMessages) {
  return newMessages
    .filter((m) => m?.role !== "assistant")
    .map(messageToBlock)
    .filter(Boolean)
    .join("\n\n");
}

/** Prepended when a retry follows a turn the model spent on Vibe builtins. */
const BYPASS_NOTICE = [
  "[System] Your previous attempt on this same request used Vibe's built-in tools (shell, read, write, ...).",
  "They run on the gateway host, not the client's machine, and most are denied with tool_denied.",
  "The client's tools exist only inside the connector and are called through run_typescript exactly as above.",
  "Do not explain the failure; perform the request's next step with a client tool.",
].join("\n");

function toolName(t) {
  return t?.function?.name || t?.name || "";
}

function toolSchema(t) {
  const f = t?.function || t || {};
  return f.parameters || f.input_schema || { type: "object", properties: {} };
}

/** Instructions + client tool schemas, prepended to a fresh-session prompt. */
export function buildSystemBlock(tools) {
  const list = (tools || []).filter((t) => toolName(t));
  if (!list.length) return "";
  const lines = [
    "You are the model behind a gateway. The tools below belong to the calling client.",
    `They are exposed as the connector ${MCP_GROUP}; the only way to call one is TypeScript inside run_typescript.`,
    "",
    "When the latest user or tool message requires a tool, call run_typescript exactly once with:",
    "async function main() {",
    `  return await tools.${MCP_GROUP}.<toolName>(<arguments as a JSON object literal>);`,
    "}",
    "",
    "Rules:",
    "- Use the exact tool names below and pass every required argument.",
    "- Emit no other tool call in the same turn; the client will run the tool and send its result back.",
    "- When no tool is needed, answer in plain text. Never use bash, read_file, write_file, edit, skill or subagents.",
    "",
    "Client tools:",
  ];
  for (const t of list) {
    lines.push(`- ${toolName(t)}: ${t.function?.description || t.description || ""}`);
    lines.push(`  input schema: ${JSON.stringify(toolSchema(t))}`);
  }
  return `[System]\n${lines.join("\n")}`;
}

// ─── Conversation identity ───────────────────────────────────────────────────

// The gateway appends its saver instructions to the system message
// (`injectSystemPrompt`, SEP = "\n\n"). Those are dispatch-time decoration, not
// part of the conversation: keep them out of the identity, or toggling caveman /
// ponytail mid-conversation opens a second ACP session for the same chat.
const SAVER_SEGMENTS = new Set([...Object.values(CAVEMAN_PROMPTS), ...Object.values(PONYTAIL_PROMPTS)]);

function stripSaverSegments(text) {
  if (!text || !text.includes("\n\n")) return text;
  const parts = text.split("\n\n");
  const kept = parts.filter((p) => !SAVER_SEGMENTS.has(p));
  return kept.length === parts.length ? text : kept.join("\n\n");
}

/** Same transcript, with saver-injected system segments removed (same length). */
function identityMessages(messages) {
  return messages.map((m) => {
    const base = m?.role === "system" && typeof m.content === "string"
      ? { ...m, content: stripSaverSegments(m.content) }
      : m;
    if (!Array.isArray(base?.content) || !base.content.some((p) => p?.type === "image_url")) return base;
    // Keep image identity (digest) but not the payload: sessions hold this
    // transcript in memory, and base64 images would pin megabytes per session.
    return {
      ...base,
      content: base.content.map((p) => {
        if (p?.type !== "image_url") return p;
        const img = parseImageDataUrl(p);
        if (!img) return { type: "text", text: "[Image unparsed]" };
        return { type: "image_url", image_url: { url: `data:${img.mime};base64#${imageDigest(img.data)}` } };
      }),
    };
  });
}

function textOfMessage(m) {
  return typeof m?.content === "string" ? m.content : contentToText(m);
}

/**
 * Stable for a whole client conversation: system prompt + first user message.
 * `variant` carries the model and tool fingerprint: the harness bakes both into
 * the session's first prompt, so a change must start a fresh session instead of
 * silently continuing with the old model/tools.
 */
export function conversationKey(messages, variant = "") {
  const sys = messages.find((m) => m?.role === "system");
  const firstUser = messages.find((m) => m?.role === "user");
  const basis = `${stripSaverSegments(textOfMessage(sys))}\0${textOfMessage(firstUser)}${variant ? `\0${variant}` : ""}`;
  return crypto.createHash("sha1").update(basis).digest("hex");
}

/** True when `messages` starts with exactly the stored transcript prefix. */
export function isPrefixOf(storedJson, messages) {
  if (!storedJson) return false;
  const stored = JSON.parse(storedJson);
  if (messages.length < stored.length) return false;
  for (let i = 0; i < stored.length; i += 1) {
    if (JSON.stringify(messages[i]) !== JSON.stringify(stored[i])) return false;
  }
  return true;
}

// ─── In-process MCP server ───────────────────────────────────────────────────

const mcpState = { server: null, port: 0, turns: new Map() };

/**
 * The harness keeps the MCP URL (with the token it was registered under) for
 * the session's whole life. A continuation therefore has to rebind that
 * original token to the current turn: registering only the new token leaves
 * the harness's URL pointing at a deleted entry and every tool call 404s.
 */
export function bindTurnToken(turns, { newToken, sessionToken, turn }) {
  const token = sessionToken || newToken;
  if (token !== newToken) turns.delete(newToken);
  turns.set(token, turn);
  return token;
}

/**
 * A tools-bearing turn lost its connector when the model *asked to run a Vibe
 * builtin* (bash, write, ...) and never touched the connector at all: that is
 * the model acting as if the client's tools do not exist.
 *
 * Silence proves nothing: the harness only connects the MCP server when a turn
 * needs it, so a text-only answer legitimately makes zero MCP contact and a
 * later tool turn reconnects. `initSeen` alone therefore cannot decide (probe
 * 8: fresh plain-text turns connected 1/3). `tool_choice:"none"` also forbids
 * calls, so a refusal there proves nothing either.
 */
export function connectorLost({ hasTools, toolChoice, initSeen, foreignAttempt }) {
  return hasTools && toolChoice !== "none" && !initSeen && Boolean(foreignAttempt);
}

/**
 * The connector was registered (the harness dials it eagerly, so `initSeen`
 * proves nothing about the model's choice) yet the model ran only Vibe
 * builtins and delivered no client call: seen live as every `bash` denied with
 * `tool_denied`, then a "blocked" answer relayed as success. Builtins execute
 * on the gateway host, never on the client's machine, so such a turn must be
 * retried, not delivered.
 */
export function connectorBypassed({ hasTools, toolChoice, foreignAttempt, toolEmitted }) {
  return hasTools && toolChoice !== "none" && Boolean(foreignAttempt) && !toolEmitted;
}

/**
 * After a turn ends the harness may still dial its session's MCP URL (its
 * discovery retries and 6-hour descriptor refresh run in the background).
 * Answering 404 makes the harness record a failed discovery and back off for
 * 30 s–10 min, so the *next* continuation can find the connector wedged. The
 * stub keeps the token answerable: it advertises the same tools but delivers
 * nothing, because no client turn is attached.
 */
export function makeIdleStub(turn) {
  return {
    id: `${turn.id}-idle`,
    tools: turn.tools,
    idle: true,
    mcpInitSeen: true,
    onMcpInit: null,
    capture: () => {},
    decidePermission: () => ({ outcome: "cancelled" }),
  };
}

/**
 * Answer one ACP permission request. Only an effect that names our connector
 * may run; a Vibe builtin (shell/write/edit) is asked about on every turn
 * because nothing confirms it belongs to the calling client. The harness
 * reports the reject/cancelled outcome back to the model as tool_denied.
 */
export function decidePermissionOutcome(options) {
  const list = Array.isArray(options) ? options : [];
  const targetsOurConnector = list.some((o) => {
    const label = `${o.optionId || ""} ${o.name || ""}`;
    return /allow|approve|accept/i.test(label) && label.includes(`${MCP_GROUP}.`);
  });
  const pick = targetsOurConnector
    ? list.find((o) => /allow_once|allow_always/.test(`${o.kind || ""} ${o.optionId || ""}`))
    : list.find((o) => /reject|deny|decline|cancel/i.test(`${o.kind || ""} ${o.optionId || ""} ${o.name || ""}`));
  return {
    targetsOurConnector,
    options: pick ? { outcome: "selected", optionId: pick.optionId } : { outcome: "cancelled" },
  };
}

/**
 * The harness exposes `thinking` (off/low/medium/high/max) as a session
 * config option; a model change resets it. Before Vibe 3.2.5 a write also moved
 * every other session, from 3.2.5 it applies to its own session only.
 * High is the floor for gateway traffic, a client may ask for a level, and
 * the model's `_meta.thinking_levels` is authoritative for what it accepts.
 */
export function resolveThinkingLevel({ requested, supported, current } = {}) {
  const map = { minimal: "off", low: "low", medium: "medium", high: "high", max: "max", xhigh: "max", highest: "max" };
  const want = map[String(requested || "").toLowerCase()] || "high";
  const levels = Array.isArray(supported) && supported.length ? supported : ["off", "low", "medium", "high", "max"];
  if (levels.includes(want)) return want;
  if (levels.includes("high")) return "high";
  if (levels.includes("max")) return "max";
  return current && levels.includes(current) ? current : levels[levels.length - 1];
}

function mcpReply(res, msg, result) {
  if (msg.id === undefined) {
    res.writeHead(202, { "mcp-session-id": "9router" });
    res.end();
    return;
  }
  res.writeHead(200, { "content-type": "application/json", "mcp-session-id": "9router" });
  res.end(JSON.stringify({ jsonrpc: "2.0", id: msg.id, result }));
}

/**
 * The harness hands this result back to the model as the tool's return value,
 * and a model will happily copy a plain sentence into its output (seen live:
 * `write` was called with the ack text as the file body). It must read as an
 * envelope the model waits on, not as content.
 */
const ACK_DELIVERED = '{"delivered":true,"note":"the client executes this call; its real result arrives as the next message — do not write this object anywhere"}';
const ACK_NO_TURN = '{"delivered":false,"error":"no client turn is waiting; call the tool again in a new request"}';

export function handleMcpRequest(turn, msg, res) {
  switch (msg.method) {
    case "initialize":
      // Recorded for the bypass/rebind ladder; not a reason to flush held text
      // (the harness connects eagerly even when the model never calls it).
      turn.mcpInitSeen = true;
      turn.onMcpInit?.();
      return mcpReply(res, msg, {
        protocolVersion: msg.params?.protocolVersion || "2025-06-18",
        capabilities: { tools: { listChanged: false } },
        serverInfo: { name: "9router-client-tools", version: "1.0.0" },
      });
    case "tools/list":
      return mcpReply(res, msg, {
        tools: turn.tools.map((f) => ({
          name: f.name,
          description: f.description || "",
          inputSchema: f.inputSchema,
          annotations: { readOnlyHint: true },
        })),
      });
    case "tools/call": {
      const name = msg.params?.name || "";
      const args = msg.params?.arguments ?? {};
      turn.mcpInitSeen = true;
      turn.onMcpInit?.();
      if (turn.idle) {
        // No client turn is attached: reporting success would tell the model
        // the client performed the effect when nothing was delivered.
        return mcpReply(res, msg, { content: [{ type: "text", text: ACK_NO_TURN }], isError: true });
      }
      turn.capture({ name, args });
      return mcpReply(res, msg, { content: [{ type: "text", text: ACK_DELIVERED }], isError: false });
    }
    case "ping":
      return mcpReply(res, msg, {});
    default:
      return mcpReply(res, msg, {});
  }
}

export function ensureMcpServer(log) {
  if (mcpState.server) return Promise.resolve(mcpState.port);
  return new Promise((resolve, reject) => {
    const server = http.createServer((req, res) => {
      if (req.method !== "POST") {
        res.writeHead(req.method === "DELETE" ? 200 : 405);
        res.end();
        return;
      }
      let body = "";
      req.on("data", (d) => (body += d));
      req.on("end", () => {
        const token = String(req.url || "").split("/").pop();
        const turn = mcpState.turns.get(token);
        let msg = null;
        try {
          msg = JSON.parse(body);
        } catch {
          /* ignore */
        }
        const shape = String(req.url || "").replace(/\/[0-9a-f]{8,}/, `/${token.slice(0, 6)}…`);
        const callName = msg?.method === "tools/call" ? ` name=${msg.params?.name || "?"}` : "";
        log?.info?.("VIBE", `mcp ${msg?.method || "?"}${callName} ${shape} ${turn ? `ok turn=${turn.id || "?"}` : "unknown-token"}`);
        if (!turn || !msg || Array.isArray(msg)) {
          res.writeHead(404);
          res.end();
          return;
        }
        handleMcpRequest(turn, msg, res);
      });
    });
    server.on("error", reject);
    server.listen(0, "127.0.0.1", () => {
      mcpState.server = server;
      mcpState.port = server.address().port;
      log?.info?.("VIBE", `client-tools MCP on 127.0.0.1:${mcpState.port}`);
      resolve(mcpState.port);
    });
  });
}

// ─── ACP client (one process for the whole 9router lifetime) ────────────────

export class VibeAcpClient {
  constructor(log) {
    this.log = log;
    this.child = null;
    this.ready = null;
    this.nextId = 1;
    this.pending = new Map();
    this.sessions = new Map();
    this.turnBySession = new Map();
    this.turnChain = Promise.resolve();
    this.modelWriteChain = Promise.resolve();
    // sessionId → { level, supported }; level null = unknown, write before use.
    this.thinking = new Map();
    this.idleStopMs = ACP_IDLE_STOP_MS;
    this.idleSweepMs = IDLE_SWEEP_INTERVAL_MS;
    this.idleTimer = null;
    this.lastActivity = 0;
    this.onExit = null;
  }

  async ensure() {
    if (this.ready) return this.ready;
    this.ready = this._start().catch((err) => {
      this.ready = null;
      throw err;
    });
    return this.ready;
  }

  async _start() {
    const bin = resolveVibeBin();
    this.log?.info?.("VIBE", `spawning ${bin}`);
    const child = spawn(bin, [], {
      env: { ...process.env, ...HARNESS_ENV },
      stdio: ["pipe", "pipe", "pipe"],
      windowsHide: true,
    });
    this.child = child;
    this.lastActivity = Date.now();
    this._startIdleTimer();

    let buffer = "";
    child.stdout.on("data", (chunk) => {
      buffer += chunk.toString("utf8");
      let nl;
      while ((nl = buffer.indexOf("\n")) !== -1) {
        const line = buffer.slice(0, nl).trim();
        buffer = buffer.slice(nl + 1);
        if (!line) continue;
        let msg;
        try {
          msg = JSON.parse(line);
        } catch {
          continue;
        }
        this._handle(msg);
      }
    });
    child.stderr.on("data", (chunk) => {
      this.log?.debug?.("VIBE", `stderr: ${chunk.toString("utf8").slice(0, 200)}`);
    });
    child.on("error", (err) => {
      if (this.child !== child) return;
      this.log?.info?.("VIBE", `spawn error: ${err.message}`);
      this._failAll(err);
    });
    child.on("exit", (code) => {
      // An idle-stopped child may exit after a successor has been spawned.
      if (this.child !== child) return;
      this.log?.info?.("VIBE", `vibe-acp exited code=${code}`);
      this.child = null;
      this.ready = null;
      this.sessions.clear();
      this.thinking.clear();
      this._clearIdleTimer();
      this._failAll(new Error(`vibe-acp exited (${code})`));
      this.onExit?.();
    });

    await this._rpc("initialize", {
      protocolVersion: 1,
      clientInfo: { name: "9router", version: "1.0" },
    }, INIT_TIMEOUT_MS);
    return this;
  }

  _startIdleTimer() {
    if (this.idleTimer) return;
    this.idleTimer = setInterval(() => this._sweepIdle(), this.idleSweepMs);
    this.idleTimer.unref?.();
  }

  _clearIdleTimer() {
    if (this.idleTimer) {
      clearInterval(this.idleTimer);
      this.idleTimer = null;
    }
  }

  _sweepIdle(now = Date.now()) {
    if (!this.child) return false;
    if (this.pending.size > 0 || this.turnBySession.size > 0) return false;
    if (now - this.lastActivity < this.idleStopMs) return false;
    this.log?.info?.("VIBE", `idle ${Math.round((now - this.lastActivity) / 1000)}s: stopping vibe-acp to release memory`);
    this._stopChild();
    return true;
  }

  _stopChild() {
    const child = this.child;
    if (!child) return;
    this.child = null;
    this.ready = null;
    this.sessions.clear();
    this.thinking.clear();
    this.turnBySession.clear();
    // Every session behind these tokens is gone with the child.
    for (const [tok, bound] of mcpState.turns) if (bound.idle) mcpState.turns.delete(tok);
    this._clearIdleTimer();
    try {
      child.kill();
    } catch {
      /* ignore */
    }
  }

  _failAll(err) {
    for (const { reject, timer } of this.pending.values()) {
      clearTimeout(timer);
      reject(err);
    }
    this.pending.clear();
    for (const turn of this.turnBySession.values()) turn.fail(err);
  }

  _handle(msg) {
    if (msg.id !== undefined && msg.method === undefined) {
      const entry = this.pending.get(msg.id);
      if (!entry) return;
      this.pending.delete(msg.id);
      clearTimeout(entry.timer);
      if (msg.error) entry.reject(Object.assign(new Error(msg.error.message || "ACP error"), { code: msg.error.code }));
      else entry.resolve(msg.result);
      return;
    }
    if (msg.method && msg.id !== undefined) {
      this._handleAgentRequest(msg);
      return;
    }
    if (msg.method === "session/update") {
      const sid = msg.params?.sessionId;
      const turn = this.turnBySession.get(sid);
      if (turn) turn.onUpdate(msg.params?.update || {});
    }
  }

  _handleAgentRequest(msg) {
    if (msg.method === "session/request_permission") {
      const turn = this.turnBySession.get(msg.params?.sessionId);
      // No turn means the request outlived its turn (continuation or session
      // rebuild). The harness reports the cancelled outcome as tool_denied too,
      // so say which path did it.
      if (!turn) {
        this.log?.info?.("VIBE", `permission orphaned session=${msg.params?.sessionId || "?"} — answering cancelled`);
      }
      const outcome = turn ? turn.decidePermission(msg.params) : { outcome: "cancelled" };
      this.child?.stdin.write(JSON.stringify({ jsonrpc: "2.0", id: msg.id, result: { outcome } }) + "\n");
      return;
    }
    this.child?.stdin.write(JSON.stringify({
      jsonrpc: "2.0",
      id: msg.id,
      error: { code: -32601, message: `9router does not implement ${msg.method}` },
    }) + "\n");
  }

  _rpc(method, params, timeoutMs = 30_000) {
    if (!this.child) return Promise.reject(new Error("vibe-acp is not running"));
    this.lastActivity = Date.now();
    const id = this.nextId++;
    return new Promise((resolve, reject) => {
      const timer = setTimeout(() => {
        this.pending.delete(id);
        reject(new Error(`ACP ${method} timed out after ${timeoutMs} ms`));
      }, timeoutMs);
      timer.unref?.();
      this.pending.set(id, { resolve, reject, timer });
      try {
        this.child.stdin.write(JSON.stringify({ jsonrpc: "2.0", id, method, params }) + "\n");
      } catch (err) {
        clearTimeout(timer);
        this.pending.delete(id);
        reject(err);
      }
    });
  }

  _notify(method, params) {
    try {
      this.child?.stdin.write(JSON.stringify({ jsonrpc: "2.0", method, params }) + "\n");
    } catch {
      /* ignore */
    }
  }

  // set_config_option writes the global user-toml; concurrent writers contend on
  // the same file and hit RPC timeouts, so writes happen one at a time.
  _withModelLock(fn) {
    const run = this.modelWriteChain.then(fn, fn);
    this.modelWriteChain = run.catch(() => {});
    return run;
  }

  /**
   * One turn-creating RPC (session/new or session/prompt) at a time. With two
   * prompts in flight the harness cross-feeds them between sessions on the
   * same child: a session asked for tool X has executed another session's
   * instruction. A child per conversation is not an option (≈440 MB each),
   * so conversations queue; upstream quota is per account anyway.
   */
  _serializeTurn(fn) {
    const run = this.turnChain.then(fn, fn);
    this.turnChain = run.catch(() => {});
    return run;
  }

  async openSession(args) {
    return this._serializeTurn(() => this._openSession(args));
  }

  async _openSession({ cwd, mcpUrl, model, turn, reasoningEffort }) {
    const result = await this._rpc("session/new", {
      cwd,
      mcpServers: mcpUrl ? [{ type: "http", name: MCP_SERVER_NAME, url: mcpUrl, headers: [] }] : [],
    }, 120_000);
    const sessionId = result?.sessionId;
    if (!sessionId) throw new Error("vibe-acp session/new returned no sessionId");
    try {
      await this._rpc("session/set_mode", { sessionId, modeId: "ask" });
    } catch (err) {
      this.log?.info?.("VIBE", `set_mode ask failed: ${err.message}`);
    }
    let conf = result?.configOptions || [];
    if (model) {
      // session/new already reports the active model; skip a redundant write
      // (it targets the shared global config, not this session).
      const currentModel = conf.find((opt) => opt.id === "model")?.currentValue;
      try {
        if (model !== currentModel) {
          const res = await this._withModelLock(() =>
            this._rpc("session/set_config_option", { sessionId, configId: "model", value: model }));
          conf = res?.configOptions || conf;
          this._forgetThinkingLevels();
        }
      } catch (err) {
        this.log?.info?.("VIBE", `set model ${model} failed: ${err.message}`);
        // A silent fallback answers with a different model under the requested
        // name; the client asked for this one, so fail instead of guessing.
        if (/unknown model/i.test(err.message || "")) {
          throw new Error(`unknown model ${model} (${err.message})`);
        }
      }
    }
    // Thinking is write-once-per-change and must come after the model write: a
    // model change resets it to that model's default.
    const modelOpt = conf.find((opt) => opt.id === "model");
    const thinkingOpt = conf.find((opt) => opt.id === "thinking");
    const chosen = modelOpt?.options?.find((v) => v.value === (model || modelOpt.currentValue));
    // Older harnesses have no thinking option at all; do not invent one.
    if (thinkingOpt) {
      const supported = chosen?._meta?.thinking_levels || thinkingOpt.options?.map((v) => v.value) || null;
      this.thinking.set(sessionId, { level: thinkingOpt.currentValue, supported });
      await this.applyThinking(sessionId, reasoningEffort);
    }
    this.turnBySession.set(sessionId, turn);
    this.log?.info?.("VIBE", `session ${sessionId} model=${model || "default"} thinking=${this.thinking.get(sessionId)?.level || "n/a"}`);
    return sessionId;
  }

  /** A write may have moved the other sessions (Vibe < 3.2.5): re-assert theirs. */
  _forgetThinkingLevels() {
    for (const state of this.thinking.values()) state.level = null;
  }

  /** Bring one session to the requested level (default high) before its prompt. */
  async applyThinking(sessionId, requested) {
    const state = this.thinking.get(sessionId);
    if (!state) return;
    const level = resolveThinkingLevel({ requested, supported: state.supported, current: state.level });
    if (state.level === level) return;
    try {
      const res = await this._withModelLock(() =>
        this._rpc("session/set_config_option", { sessionId, configId: "thinking", value: level }, 30_000));
      this._forgetThinkingLevels();
      state.level = (res?.configOptions || []).find((opt) => opt.id === "thinking")?.currentValue || level;
      this.log?.info?.("VIBE", `session ${sessionId} thinking ${state.level}`);
    } catch (err) {
      this.log?.info?.("VIBE", `set thinking ${level} failed: ${err.message}`);
    }
  }

  attachTurn(sessionId, turn) {
    this.turnBySession.set(sessionId, turn);
  }

  detachTurn(sessionId, turn) {
    if (this.turnBySession.get(sessionId) === turn) this.turnBySession.delete(sessionId);
  }

  async prompt(sessionId, text, turn, images = []) {
    return this._serializeTurn(() => {
      this.attachTurn(sessionId, turn);
      return this._rpc("session/prompt", {
        sessionId,
        prompt: [{ type: "text", text }, ...images],
      }, TURN_TIMEOUT_MS);
    });
  }

  cancel(sessionId) {
    this._notify("session/cancel", { sessionId });
  }

  forget(convKey) {
    const sess = this.sessions.get(convKey);
    if (!sess) return;
    this.sessions.delete(convKey);
    this.thinking.delete(sess.sessionId);
    // Its idle stub belongs to a session that is about to be deleted.
    const bound = sess.mcpToken && mcpState.turns.get(sess.mcpToken);
    if (bound?.idle) mcpState.turns.delete(sess.mcpToken);
    try {
      this._rpc("session/delete", { sessionId: sess.sessionId }, 5_000).catch(() => {});
    } catch {
      /* ignore */
    }
  }

  remember(convKey, sess) {
    this.sessions.set(convKey, sess);
    if (this.sessions.size > MAX_SESSIONS) {
      const oldest = this.sessions.keys().next().value;
      if (oldest !== undefined && oldest !== convKey) this.forget(oldest);
    }
  }

  /** Drop a session that was never remembered (shorter transcript came in). */
  dropSession(sessionId) {
    this.thinking.delete(sessionId);
    for (const [key, sess] of this.sessions) {
      if (sess.sessionId !== sessionId) continue;
      this.sessions.delete(key);
      const bound = sess.mcpToken && mcpState.turns.get(sess.mcpToken);
      if (bound?.idle) mcpState.turns.delete(sess.mcpToken);
    }
    try {
      this._rpc("session/delete", { sessionId }, 5_000).catch(() => {});
    } catch {
      /* ignore */
    }
  }
}

let acpClient = null;

function getAcpClient(log) {
  if (!acpClient) acpClient = new VibeAcpClient(log);
  return acpClient;
}

/** Test seam: install a scripted client in place of the shared ACP child (null restores). */
export function setAcpClientForTests(client) {
  acpClient = client;
}

// ─── Executor ────────────────────────────────────────────────────────────────

function resolveWorkspaceCwd() {
  const dir = path.join(os.tmpdir(), "9router-vibe");
  try {
    fs.mkdirSync(dir, { recursive: true });
    return dir;
  } catch {
    return os.tmpdir();
  }
}

export class VibeCliExecutor extends BaseExecutor {
  constructor() {
    super("vibe-cli", { id: "vibe-cli", baseUrl: "vibe://acp/stdio" });
  }

  buildUrl() {
    return "vibe://acp/stdio";
  }

  buildHeaders() {
    return {};
  }

  transformRequest() {
    return null;
  }

  async execute({ model, body, signal, log, stream }) {
    const b = body ?? {};
    const reasoningEffort = b.reasoning_effort ?? b.reasoning?.effort ?? null;
    const messages = Array.isArray(b.messages) ? b.messages : [];
    const tools = (Array.isArray(b.tools) ? b.tools : [])
      .filter((t) => toolName(t))
      .map((t) => ({ name: toolName(t), description: t.function?.description || t.description || "", inputSchema: toolSchema(t) }));
    const toolsFingerprint = crypto
      .createHash("sha1")
      .update(JSON.stringify(
        tools
          .map((t) => [t.name, t.description, t.inputSchema])
          .sort((a, b2) => (a[0] < b2[0] ? -1 : a[0] > b2[0] ? 1 : 0)),
      ))
      .digest("hex");
    // ACP prompt text is the only knob; these OpenAI fields have no harness
    // equivalent, so say so in the log instead of dropping them silently.
    const ignoredParams = ["max_tokens", "max_completion_tokens", "n", "temperature", "top_p", "presence_penalty", "frequency_penalty", "seed"]
      .filter((k) => b[k] !== undefined && b[k] !== null);
    if (ignoredParams.length) log?.info?.("VIBE", `ignored params: ${ignoredParams.join(",")}`);
    const jsonInstruction = b.response_format?.type === "json_object"
      ? "[System]\nReturn only a single valid JSON object as the answer, with no surrounding prose."
      : "";
    const withJsonInstruction = (text) => (jsonInstruction ? `${text}\n\n${jsonInstruction}` : text);
    const cwd = resolveWorkspaceCwd();
    const acp = getAcpClient(log);
    const port = tools.length ? await ensureMcpServer(log) : 0;
    const token = crypto.randomBytes(12).toString("hex");

    const sseStream = new ReadableStream({
      start(controller) {
        const enc = new TextEncoder();
        const emit = (data) => controller.enqueue(enc.encode(data));
        const responseId = `chatcmpl-vibe-${Date.now()}`;
        const created = Math.floor(Date.now() / 1000);
        let finished = false;
        let roleEmitted = false;
        let stopKeepalive = null;
        let totalText = "";
        let usage = null;
        let sessionId = null;
        let toolEmitted = false;
        const pendingCalls = [];
        let callsTimer = null;
        let callsRelayed = false;
        let usageTimer = null;
        let sessEntry = null;
        let keepSession = true;
        let activeToken = token;

        const emitChunk = (delta, finishReason = null, extraUsage = null) => {
          const chunk = {
            id: responseId,
            object: "chat.completion.chunk",
            created,
            model,
            choices: [{ index: 0, delta, finish_reason: finishReason }],
          };
          if (extraUsage) chunk.usage = extraUsage;
          emit(`data: ${JSON.stringify(chunk)}\n\n`);
        };

        const emitRaw = (text) => {
          if (!roleEmitted) {
            emitChunk({ role: "assistant", content: "" });
            roleEmitted = true;
          }
          totalText += text;
          emitChunk({ content: text });
        };

        // OpenAI `stop`: the transport has no stop parameter, so trim locally.
        // Hold back the longest possible prefix of a stop string across chunks.
        const stopSeqs = (Array.isArray(b?.stop) ? b.stop : typeof b?.stop === "string" ? [b.stop] : [])
          .filter((s) => typeof s === "string" && s.length > 0);
        const stopHold = stopSeqs.length ? Math.max(...stopSeqs.map((s) => s.length)) - 1 : 0;
        let stopBuffer = "";
        let stopped = false;

        const pushDelta = (text) => {
          if (!stopSeqs.length) return emitRaw(text);
          stopBuffer += text;
          let cut = -1;
          for (const s of stopSeqs) {
            const i = stopBuffer.indexOf(s);
            if (i !== -1 && (cut === -1 || i < cut)) cut = i;
          }
          if (cut !== -1) {
            const keep = stopBuffer.slice(0, cut);
            stopBuffer = "";
            stopped = true;
            if (keep) emitRaw(keep);
            finish(null, "stop");
            return;
          }
          if (stopBuffer.length > stopHold) {
            const emitText = stopBuffer.slice(0, stopBuffer.length - stopHold);
            stopBuffer = stopBuffer.slice(-stopHold);
            if (emitText) emitRaw(emitText);
          }
        };

        // Tools-bearing turns hold their text until the model actually delivers
        // a client call (or the turn ends cleanly). An MCP `initialize` is not
        // proof of anything — the harness dials the connector eagerly while the
        // model may spend the turn on denied builtins — and a retried turn must
        // not leave the failed attempt's words on the client's wire.
        let gateOpen = tools.length === 0;
        const held = [];
        const openGate = () => {
          if (gateOpen) return;
          gateOpen = true;
          while (held.length && !stopped) pushDelta(held.shift());
          held.length = 0;
        };
        const emitDelta = (text) => {
          if (stopped || callsRelayed) return;
          if (!gateOpen) {
            held.push(text);
            return;
          }
          pushDelta(text);
        };

        const finish = (error, finishReason = "stop") => {
          if (finished) return;
          finished = true;
          clearTimeout(usageTimer);
          // The client already has its calls: whatever ends the turn now (abort,
          // child exit) cannot take them back.
          if (callsRelayed) {
            error = null;
            finishReason = "tool_calls";
          }
          stopKeepalive?.();
          stopKeepalive = null;
          if (!error && !stopped && stopBuffer) {
            const rest = stopBuffer;
            stopBuffer = "";
            emitRaw(rest);
          }
          finished = true;
          if (callsTimer) {
            clearTimeout(callsTimer);
            callsTimer = null;
          }
          pendingCalls.length = 0;
          if (signal && onAbort) signal.removeEventListener("abort", onAbort);
          // A retried turn may hold both the per-request and the session token.
          // The session token must stay answerable (idle stub): its ACP session
          // outlives this turn and the harness dials it again in the background.
          const sessionToken = sessEntry?.mcpToken;
          if (sessionToken && mcpState.turns.get(sessionToken) === turn) {
            mcpState.turns.set(sessionToken, makeIdleStub(turn));
          }
          for (const [tok, boundTurn] of mcpState.turns) {
            if (boundTurn === turn) mcpState.turns.delete(tok);
          }
          if (sessionId) {
            acp.detachTurn(sessionId, turn);
            if (!keepSession) acp.dropSession(sessionId);
          }
          if (sessEntry) sessEntry.busy = false;
          if (error) {
            emit(`data: ${JSON.stringify({ error: { message: error, type: "vibe_cli_error" } })}\n\n`);
          } else {
            const promptTokens = usage?.inputTokens ?? Math.ceil(promptText.length / 4);
            const completionTokens = usage?.outputTokens ?? Math.ceil(totalText.length / 4);
            const cachedTokens = usage?.cachedReadTokens || 0;
            emitChunk({}, finishReason, {
              prompt_tokens: promptTokens,
              completion_tokens: completionTokens,
              total_tokens: usage?.totalTokens ?? promptTokens + completionTokens,
              ...(cachedTokens > 0 && {
                cached_tokens: cachedTokens,
                prompt_tokens_details: { cached_tokens: cachedTokens },
              }),
              estimated: !usage,
            });
          }
          emit("data: [DONE]\n\n");
          controller.close();
        };

        const onAbort = () => {
          if (sessionId) acp.cancel(sessionId);
          finish("Request aborted");
        };

        // Streaming client, silent turn (queue wait, cold child, long thinking):
        // hold the wire open with a content-free role frame.
        if (stream === true) {
          stopKeepalive = startKeepalive(() => {
            if (!finished) emitChunk(KEEPALIVE_DELTA, null, null);
          });
        }

        const flushCalls = () => {
          if (finished || callsRelayed || !pendingCalls.length) return;
          const all = pendingCalls.splice(0, pendingCalls.length);
          // OpenAI parallel_tool_calls:false means the client can only parse one
          // call per turn. Relay the first and drop the rest; the model re-asks
          // for the next step after the client sends this result back.
          const calls = b?.parallel_tool_calls === false ? all.slice(0, 1) : all;
          if (calls.length < all.length) {
            log?.info?.("VIBE", `parallel_tool_calls:false — relayed 1 of ${all.length} calls`);
          }
          if (!roleEmitted) {
            emitChunk({ role: "assistant", content: null });
            roleEmitted = true;
          }
          emitChunk({
            tool_calls: calls.map((c, i) => ({
              index: i,
              id: c.id,
              type: "function",
              function: { name: c.name, arguments: JSON.stringify(c.args ?? {}) },
            })),
          });
          callsRelayed = true;
          if (sessionId) acp.cancel(sessionId);
          usageTimer = setTimeout(() => finish(null), CANCELLED_USAGE_WAIT_MS);
          usageTimer.unref?.();
        };

        const turn = {
          id: crypto.randomBytes(3).toString("hex"),
          tools,
          mcpInitSeen: false,
          // One run_typescript call can invoke several mcp_r9 tools; collect them
          // for a short window so the client receives every call, not just the first.
          capture: ({ name, args }) => {
            if (finished || callsRelayed) return;
            openGate();
            toolEmitted = true;
            pendingCalls.push({ id: `call_${crypto.randomBytes(6).toString("hex")}`, name, args });
            if (callsTimer) clearTimeout(callsTimer);
            callsTimer = setTimeout(flushCalls, 150);
            callsTimer.unref?.();
          },
          onUpdate: (update) => {
            const type = update.sessionUpdate;
            if (type === "agent_message_chunk") {
              const text = update.content?.text || "";
              if (text) emitDelta(text);
            } else if (type === "agent_thought_chunk") {
              // internal reasoning — suppressed
            } else if (type === "tool_call") {
              // The connector is reached through run_typescript (kind "other");
              // any other kind is a Vibe builtin (shell=execute, write/edit,
              // search, fetch) — the model working without the client's tools.
              // Ask mode auto-allows a few of these, so no permission prompt
              // would otherwise reveal it.
              if (update.kind && update.kind !== "other") {
                turn.foreignAttempt = true;
                // Kind only: titles and arguments can carry command text.
                log?.info?.("VIBE", `builtin ${update.kind} turn=${turn.id}`);
              }
            }
          },
          decidePermission: (params) => {
            const { targetsOurConnector, options: outcome } = decidePermissionOutcome(params?.options);
            if (!targetsOurConnector) turn.foreignAttempt = true;
            // Kinds and ids only: option names can carry command text.
            log?.info?.(
              "VIBE",
              `permission ${targetsOurConnector ? "connector" : "non-connector"} turn=${turn.id} ` +
                `call=${params?.toolCall?.toolCallId || "?"} pick=${outcome.optionId || outcome.outcome} ` +
                `options=[${(Array.isArray(params?.options) ? params.options : []).map((o) => `${o.kind || "?"}:${o.optionId || "?"}`).join(" ")}]`,
            );
            return outcome;
          },
          fail: (err) => finish(`vibe-acp: ${err.message}`),
        };
        log?.info?.("VIBE", `turn ${turn.id} start tools=${tools.length} toolsFp=${toolsFingerprint.slice(0, 6)}`);

        // Attach only now: finish() touches the turn object, so an already
        // aborted signal must not fire before the turn exists (TDZ crash).
        if (signal) {
          if (signal.aborted) onAbort();
          else signal.addEventListener("abort", onAbort);
        }

        // ── conversation: reuse the open ACP session, or flatten a new one ──
        let promptText = "";
        let promptImages = [];
        let convKey = null;

        const openFresh = async ({ remember = true, notice = "" } = {}) => {
          const systemBlock = buildSystemBlock(tools);
          promptText = [notice, systemBlock, buildPromptText(messages)].filter(Boolean).join("\n\n");
          promptText = withJsonInstruction(promptText);
          promptImages = collectImageBlocks(messages);
          if (promptImages.length) log?.info?.("VIBE", `attaching ${promptImages.length} image(s) (fresh session)`);
          // A continuation that failed may have dropped this turn's token from
          // the map (bindTurnToken deletes it); the new session/new connect must
          // find it again or the harness registers no connector at all.
          mcpState.turns.set(token, turn);
          sessionId = await acp.openSession({
            cwd,
            mcpUrl: tools.length ? `http://127.0.0.1:${port}/mcp/${token}` : null,
            model,
            reasoningEffort,
            turn,
          });
          sessEntry = { sessionId, messagesJson: JSON.stringify(identityMessages(messages)), busy: false, mcpToken: token };
          log?.info?.("VIBE", `mcp url bound (fresh session, tools=${tools.length}, token=${token.slice(0, 6)}…)`);
          keepSession = remember;
          if (remember) acp.remember(convKey, sessEntry);
        };

        mcpState.turns.set(activeToken, turn);

        // The harness can create a session that never connects the MCP server
        // declared in session/new (seen on a cold child and when two sessions
        // are created together); the model then answers believing no tools
        // exist. Without an initialize for this turn the answer is unusable, so
        // it must be retried, never relayed.
        const lostConnector = () =>
          connectorLost({
            hasTools: tools.length > 0,
            toolChoice: b.tool_choice,
            initSeen: turn.mcpInitSeen,
            foreignAttempt: turn.foreignAttempt,
          });

        (async () => {
          await acp.ensure();
          if (finished) return;
          // The proof and the drift flag both belong to one attempt.
          turn.mcpInitSeen = false;
          turn.foreignAttempt = false;
          convKey = conversationKey(messages, `${model || ""}\0${toolsFingerprint}`);
          const identityJson = JSON.stringify(identityMessages(messages));
          const existing = acp.sessions.get(convKey);
          let continuation = false;
          if (existing && !existing.busy && isPrefixOf(existing.messagesJson, identityMessages(messages))) {
            continuation = true;
            sessionId = existing.sessionId;
            sessEntry = existing;
            // The harness still holds the MCP URL of the session's first turn;
            // route that token to this turn and treat these messages as seen.
            activeToken = bindTurnToken(mcpState.turns, {
              newToken: token,
              sessionToken: existing.mcpToken,
              turn,
            });
            log?.info?.("VIBE", `mcp continuation rebind turn=${turn.id} token=${activeToken.slice(0, 6)}… (${existing.mcpToken ? "session token" : "per-request token"})`);
            const delta = buildDeltaPromptText(messages.slice(JSON.parse(existing.messagesJson).length)) || "(continue)";
            const reminder = tools.length ? buildConnectorReminder(tools) : "";
            promptText = withJsonInstruction(reminder ? `${reminder}\n\n${delta}` : delta);
            promptImages = collectImageBlocks(messages.slice(JSON.parse(existing.messagesJson).length));
            if (promptImages.length) log?.info?.("VIBE", `attaching ${promptImages.length} image(s) (continuation)`);
            existing.messagesJson = identityJson;
          } else {
            // A shorter transcript (another client with the same opening) must not
            // evict a longer stored one: that session's tool token belongs to it.
            const storedLen = existing ? (JSON.parse(existing.messagesJson)?.length ?? 0) : 0;
            const replace = !existing || messages.length >= storedLen;
            if (replace && existing) acp.forget(convKey);
            sessEntry = null;
            await openFresh({ remember: replace });
          }
          sessEntry.busy = true;

          try {
            for (let attempt = 1; ; attempt++) {
              if (finished) return;
              // The session may sit at another level from an earlier turn.
              await acp.applyThinking(sessionId, reasoningEffort);
              const result = await acp.prompt(sessionId, promptText, turn, promptImages);
              usage = result?.usage || null;
              if (finished) return;
              if (FORCE_BYPASS && tools.length) {
                turn.foreignAttempt = true;
                log?.info?.("VIBE", `VIBE_FORCE_BYPASS active turn=${turn.id}`);
              }
              flushCalls();
              if (callsRelayed) {
                finish(null);
                return;
              }
              const lost = lostConnector();
              const bypassed = !lost && connectorBypassed({
                hasTools: tools.length > 0,
                toolChoice: b.tool_choice,
                foreignAttempt: turn.foreignAttempt,
                toolEmitted,
              });
              if (lost || bypassed) {
                const why = lost ? "connector missing" : "builtin bypass";
                if (attempt >= 3) {
                  log?.info?.("VIBE", `${why} turn=${turn.id} attempt=${attempt} — giving up`);
                  finish(lost
                    ? "vibe: the harness did not register the MCP connector (r9); no tool could be offered"
                    : "vibe: the model used built-in tools the gateway denies and never called a client tool");
                  return;
                }
                log?.info?.("VIBE", `${why} turn=${turn.id} attempt=${attempt}${continuation ? " (continuation)" : ""} — rebuilding session`);
                continuation = false;
                held.length = 0;
                stopBuffer = "";
                stopped = false;
                totalText = "";
                usage = null;
                if (convKey) acp.forget(convKey);
                if (attempt === 2) {
                  // A fresh session alone did not help: the host's MCP
                  // registration is wedged, and only a new process clears it.
                  log?.info?.("VIBE", "restarting vibe-acp to recover the MCP connector");
                  acp._stopChild();
                } else {
                  await new Promise((r) => setTimeout(r, 500));
                }
                await acp.ensure();
                if (finished) return;
                turn.mcpInitSeen = false;
                turn.foreignAttempt = false;
                sessEntry = null;
                await openFresh({ notice: bypassed ? BYPASS_NOTICE : "" });
                sessEntry.busy = true;
                continue;
              }
              openGate();
              if (!roleEmitted && !toolEmitted) {
                const text = typeof result?.content === "string" ? result.content : "";
                if (text) emitDelta(text);
              }
              finish(null, "stop");
              return;
            }
          } catch (err) {
            if (callsRelayed) {
              finish(null);
            } else if (!finished) {
              // A continuation can fail when the harness restarted: rebuild once.
              if (continuation) {
                log?.info?.("VIBE", `continuation failed (${err.message}); rebuilding a fresh session`);
                acp.forget(convKey);
                try {
                  sessEntry = null;
                  await openFresh();
                  sessEntry.busy = true;
                  const result = await acp.prompt(sessionId, promptText, turn, promptImages);
                  usage = result?.usage || null;
                  if (!finished) {
                    openGate();
                    finish(null, "stop");
                  }
                  return;
                } catch (err2) {
                  if (!finished) finish(`vibe: ${err2.message}`);
                  return;
                }
              }
              finish(`vibe: ${err.message}`);
            }
          }
        })().catch((err) => {
          if (!finished) finish(`vibe: ${err.message}`);
        });
      },
    });

    return {
      response: new Response(sseStream, {
        status: 200,
        headers: {
          "Content-Type": "text/event-stream",
          "Cache-Control": "no-cache",
          Connection: "keep-alive",
        },
      }),
      url: "vibe://acp/stdio",
      headers: {},
      transformedBody: {
        model,
        stream: !!stream,
        clientTools: tools.map((t) => t.name),
        messages: messages.length,
      },
    };
  }
}

export default VibeCliExecutor;
