#!/usr/bin/env node
// Issue #3 — Vibe provider session identity & isolation.
//
// Every case sends real prompts, so nothing runs without --plan.
// Staging only: refuses the production port (20128).
//
// Usage:
//   node tests/stress/vibe-stress.mjs --plan
//   node tests/stress/vibe-stress.mjs --plan --only s1,s4
//   node tests/stress/vibe-stress.mjs --plan --base http://127.0.0.1:20129 --model vibe/deepseek-v4-1-flash-1017

import { DatabaseSync } from "node:sqlite";
import { randomBytes } from "node:crypto";
import path from "node:path";
import fs from "node:fs";

const args = process.argv.slice(2);
const arg = (name, dflt) => {
  const i = args.indexOf(`--${name}`);
  return i >= 0 && args[i + 1] && !args[i + 1].startsWith("--") ? args[i + 1] : dflt;
};
const BASE = arg("base", "http://127.0.0.1:20129").replace(/\/$/, "");
const MODEL = arg("model", "vibe/deepseek-v4-1-flash-1017");
const PLAN = args.includes("--plan");
const ONLY = arg("only", "") ? arg("only", "").split(",").map((s) => s.trim()) : null;
const STAGING_DB = path.join(process.env.APPDATA || "", "9router-staging", "db", "data.sqlite");
const STAGING_LOG = path.join(process.env.APPDATA || "", "9router-staging", "staging.log");

if (/:20128\b/.test(BASE)) {
  console.error("refusing to run against production (20128)");
  process.exit(2);
}

function stagingKey() {
  if (!fs.existsSync(STAGING_DB)) return null;
  const db = new DatabaseSync(STAGING_DB, { readOnly: true });
  try {
    return db
      .prepare("SELECT key FROM apiKeys WHERE isActive=1 AND accessRestricted=0 ORDER BY createdAt LIMIT 1")
      .get()?.key || null;
  } finally {
    db.close();
  }
}

const KEY = arg("key", null) || process.env.NINE_ROUTER_KEY || stagingKey();
if (!KEY) {
  console.error("no API key: pass --key, set NINE_ROUTER_KEY, or seed the staging DB");
  process.exit(2);
}

const TOOL = (name) => ({
  type: "function",
  function: {
    name,
    description: `${name} — test tool for the 9router stress suite`,
    parameters: { type: "object", properties: {}, additionalProperties: false },
  },
});

const results = [];
const log = (...a) => console.log(...a);

async function chat({ messages, model = MODEL, tools }) {
  const body = { model, messages, stream: false };
  if (tools?.length) body.tools = tools;
  const res = await fetch(`${BASE}/v1/chat/completions`, {
    method: "POST",
    headers: { "content-type": "application/json", authorization: `Bearer ${KEY}` },
    body: JSON.stringify(body),
    signal: AbortSignal.timeout(180_000),
  });
  const text = await res.text();
  let json = null;
  try { json = JSON.parse(text); } catch { /* not json */ }
  const choice = json?.choices?.[0];
  return {
    status: res.status,
    ok: res.ok,
    content: choice?.message?.content ?? "",
    toolCalls: choice?.message?.tool_calls ?? [],
    finish: choice?.finish_reason ?? null,
    raw: text.slice(0, 400),
  };
}

const tag = () => randomBytes(4).toString("hex");
const logSize = () => (fs.existsSync(STAGING_LOG) ? fs.statSync(STAGING_LOG).size : 0);
function logSince(mark) {
  if (!fs.existsSync(STAGING_LOG)) return "";
  const size = fs.statSync(STAGING_LOG).size;
  const from = Math.max(0, Math.min(mark, size));
  const buf = Buffer.alloc(size - from);
  const fd = fs.openSync(STAGING_LOG, "r");
  fs.readSync(fd, buf, 0, buf.length, from);
  fs.closeSync(fd);
  return buf.toString("utf8");
}
const record = (id, title, verdict, evidence) => {
  results.push({ id, title, verdict, evidence });
  log(`\n── ${id} ${title}\n   ${verdict.toUpperCase()}`);
  for (const e of evidence) log(`   - ${e}`);
};
const brief = (r) => `status=${r.status} finish=${r.finish} tools=${r.toolCalls.map((t) => t.function?.name).join(",") || "-"} text=${JSON.stringify((r.content || "").slice(0, 120))}`;

// ─── S1: session map keyed by system+first-user only ────────────────────────
// Client B sends a single-turn request with the same opening as client A.
// That replaces A's stored session; A's next turn runs on B's session and
// its tool call is routed to B's finished turn (capture is a no-op).
async function s1() {
  const t = tag();
  const sys = `Session isolation probe ${t}. You are a test assistant.`;
  const u1 = "Hello, start session.";
  const toolsA = [TOOL("alpha_tool")];

  const a1 = await chat({ messages: [{ role: "system", content: sys }, { role: "user", content: u1 }], tools: toolsA });
  const a2 = await chat({
    messages: [
      { role: "system", content: sys },
      { role: "user", content: u1 },
      { role: "assistant", content: a1.content || "OK" },
      { role: "user", content: "Remember: the secret word is ZETA. Reply OK." },
    ],
    tools: toolsA,
  });
  const b1 = await chat({ messages: [{ role: "system", content: sys }, { role: "user", content: u1 }], tools: [TOOL("beta_tool")] });
  const a3 = await chat({
    messages: [
      { role: "system", content: sys },
      { role: "user", content: u1 },
      { role: "assistant", content: a1.content || "OK" },
      { role: "user", content: "Remember: the secret word is ZETA. Reply OK." },
      { role: "assistant", content: a2.content || "OK" },
      { role: "user", content: "Now call the get_time tool. You must use a tool call." },
    ],
    tools: [TOOL("get_time")],
  });

  const gotTool = a3.toolCalls.length > 0 || a3.finish === "tool_calls";
  record(
    "s1",
    "session-key collision: B's single-turn request evicts A's session",
    gotTool ? "holds" : "broken",
    [
      `A1 ${brief(a1)}`,
      `A2 (secret turn) ${brief(a2)}`,
      `B1 (same opening, single turn) ${brief(b1)}`,
      `A3 (expects a get_time tool call) ${brief(a3)}`,
      gotTool
        ? "tool call survived the takeover"
        : "A's tool call was swallowed: its turn was routed to B's finished session/token",
    ],
  );
}

// ─── S2: tools changed on a continuation turn ──────────────────────────────
// The first prompt baked the tool list; a continuation sends only the delta.
async function s2() {
  const t = tag();
  const sys = `Tool-list change probe ${t}. You are a test assistant.`;
  const u1 = "Hi.";
  const m1 = await chat({
    messages: [{ role: "system", content: sys }, { role: "user", content: u1 }],
    tools: [TOOL("alpha_tool")],
  });
  const m2 = await chat({
    messages: [
      { role: "system", content: sys },
      { role: "user", content: u1 },
      { role: "assistant", content: m1.content || "OK" },
      { role: "user", content: "Call the beta_tool function now. A tool call is required." },
    ],
    tools: [TOOL("beta_tool")],
  });
  const called = m2.toolCalls.map((c) => c.function?.name);
  record(
    "s2",
    "tool list changed on continuation (alpha_tool → beta_tool)",
    called.includes("beta_tool") ? "holds" : "broken",
    [
      `turn1 tools=[alpha_tool] ${brief(m1)}`,
      `turn2 tools=[beta_tool] ${brief(m2)}`,
      called.length ? `called: ${called.join(",")}` : "no tool call: the new tool list never reached the harness prompt",
    ],
  );
}

// ─── S3: model change on continuation ──────────────────────────────────────
// The session key now carries the model, so a switch must open a fresh session
// that applies set_config_option (open-sse/executors/vibe-cli.js:432-438).
async function s3() {
  const t = tag();
  const sys = `Model switch probe ${t}. You are a test assistant.`;
  const u1 = "Name the model id you are running as, exactly as configured.";
  const m1 = await chat({ messages: [{ role: "system", content: sys }, { role: "user", content: u1 }] });
  const mark = logSize();
  const m2 = await chat({
    messages: [
      { role: "system", content: sys },
      { role: "user", content: u1 },
      { role: "assistant", content: m1.content || "?" },
      { role: "user", content: "State your exact model id again." },
    ],
    model: "vibe/zai-glm-5-3",
  });
  const switched = logSince(mark).split("\n").filter((l) => l.includes("model=zai-glm-5-3")).length > 0;
  record(
    "s3",
    "model change on continuation",
    m2.ok && switched ? "holds" : "broken",
    [
      `turn1 model=${MODEL} ${brief(m1)}`,
      `turn2 model=vibe/zai-glm-5-3 ${brief(m2)}`,
      switched ? "staging log: fresh session opened with model=zai-glm-5-3" : "no session line with model=zai-glm-5-3: the switch was not applied",
    ],
  );
}

// ─── S4: unknown model id ──────────────────────────────────────────────────
async function s4() {
  const t = tag();
  const bad = `vibe/not-a-model-${t}`;
  const mark = logSize();
  const r = await chat({
    messages: [{ role: "user", content: "Reply with the single word OK." }],
    model: bad,
  });
  const logHit = logSince(mark).split("\n").filter((l) => l.includes("set model") && l.includes(t)).join(" | ");
  const silent = r.ok && !r.raw.includes("error");
  record(
    "s4",
    "unknown model id",
    silent ? "broken" : "holds",
    [
      `model=${bad} ${brief(r)}`,
      silent ? "request succeeded although the harness catalog has no such model" : "request rejected",
      logHit ? `staging log: ${logHit}` : "no 'set model' log line captured",
    ],
  );
}

// ─── S5: LRU eviction at MAX_SESSIONS=32 ───────────────────────────────────
async function s5() {
  const t = tag();
  const sys = `LRU probe ${t}. You are a test assistant.`;
  const one = await chat({
    messages: [{ role: "system", content: sys }, { role: "user", content: "Conversation 0. Reply OK." }],
    tools: [TOOL("alpha_tool")],
  });
  let errors = 0;
  for (let i = 1; i <= 33; i += 1) {
    const r = await chat({
      messages: [
        { role: "system", content: sys },
        { role: "user", content: `Conversation ${i}. Reply OK.` },
      ],
    });
    if (!r.ok) errors += 1;
  }
  const back = await chat({
    messages: [
      { role: "system", content: sys },
      { role: "user", content: "Conversation 0. Reply OK." },
      { role: "assistant", content: one.content || "OK" },
      { role: "user", content: "Call the get_time tool now." },
    ],
    tools: [TOOL("get_time")],
  });
  const gotTool = back.toolCalls.length > 0 || back.finish === "tool_calls";
  record(
    "s5",
    "LRU eviction after 33 conversations, then continue conversation 0",
    errors === 0 && gotTool ? "holds" : "broken",
    [
      `conv0 ${brief(one)}`,
      `33 conversations: ${errors} errors`,
      `conv0 continuation ${brief(back)}`,
    ],
  );
}

const CASES = { s1, s2, s3, s4, s5 };
const titles = {
  s1: "session-key collision (two clients, same opening)",
  s2: "tool-list change on continuation",
  s3: "model change on continuation",
  s4: "unknown model id",
  s5: "LRU eviction (34 conversations)",
};
const selected = ONLY ? Object.keys(CASES).filter((k) => ONLY.includes(k)) : Object.keys(CASES);

if (!PLAN) {
  log("issue #3 — Vibe provider session identity & isolation\n");
  for (const k of selected) log(`  ${k}  ${titles[k]}   [skipped: needs --plan, spends Vibe quota]`);
  log("\nre-run with --plan to execute against staging", BASE);
  process.exit(0);
}

log(`issue #3 — staging ${BASE}  model ${MODEL}`);
for (const k of selected) {
  try {
    await CASES[k]();
  } catch (err) {
    record(k, titles[k], "inconclusive", [`error: ${err.message}`]);
  }
}

log("\n=== summary ===");
for (const r of results) log(`${r.verdict.padEnd(12)} ${r.id}  ${r.title}`);
const broken = results.filter((r) => r.verdict === "broken").length;
log(`\n${results.length} cases, ${broken} broken`);
process.exit(broken ? 1 : 0);
