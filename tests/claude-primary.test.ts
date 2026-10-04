import test from "node:test";
import assert from "node:assert/strict";
import fs from "node:fs/promises";
import os from "node:os";
import path from "node:path";
import { randomUUID } from "node:crypto";
import { ActivityLog } from "../src/activity.ts";
import type { HenryConfig } from "../src/config.ts";
import { AdmissionController } from "../src/orchestration/admission.ts";
import { CAPABILITY_FILE, CLAUDE_GMAIL_MCP_FILE } from "../src/providers/capabilities.ts";
import { ProviderLimitLedger, claudeRateLimit, detectRunLimit } from "../src/providers/limits.ts";
import {
  ENVELOPE_TIMEOUT_ERROR,
  ProviderRunner,
  RELOGIN_COMMAND,
  claudeAssistantText,
  execute,
  failoverInfo,
  isAuthFailureResponse,
  isAuthFailureRun,
  ranTools,
  type ProviderRunnerDeps,
} from "../src/providers/runner.ts";
import { chatStreamHandler } from "../src/dashboard/server.ts";
import { safeEnvironment } from "../src/util/env.ts";
import type { ProviderEvent, ProviderName, RunResult } from "../src/types.ts";

/**
 * Claude as the PRIMARY brain: the paths that only mattered once Codex stopped being the default —
 * a logged-out Claude (exit 1, not 0), Claude's own rate-limit verdict, stream-json response
 * extraction, the dashboard's handling of partial-message streams, and the lean/connector rules.
 */

const stdout = (parsed: Record<string, unknown>): ProviderEvent => ({ timestamp: "", stream: "stdout", text: JSON.stringify(parsed), parsed });

/** The exact stream a logged-out `claude -p --output-format stream-json` printed live (2026-10-04), trimmed. */
const LOGGED_OUT_EVENTS: ProviderEvent[] = [
  stdout({ type: "system", subtype: "init", tools: [], mcp_servers: [] }),
  stdout({ type: "assistant", message: { model: "<synthetic>", content: [{ type: "text", text: "Not logged in · Please run /login" }] } }),
  stdout({ type: "result", subtype: "success", is_error: true, result: "Not logged in · Please run /login" }),
];

function run(patch: Partial<RunResult> & { provider: ProviderName }): RunResult {
  return { runId: randomUUID(), response: "", exitCode: 0, durationMs: 1, events: [], ...patch };
}

interface Harness { runner: ProviderRunner; attempts: Array<{ provider: ProviderName; args: string[] }>; notified: string[]; dataDir: string; activity: ActivityLog }

async function harness(script: Partial<Record<ProviderName, () => Partial<RunResult>>>, provider: ProviderName = "claude"): Promise<Harness> {
  const root = await fs.mkdtemp(path.join(os.tmpdir(), "henry-claude-primary-"));
  const dataDir = path.join(root, "data");
  await fs.mkdir(dataDir, { recursive: true });
  const activity = new ActivityLog(path.join(dataDir, "activity.jsonl"));
  await activity.init();
  const config = { rootDir: root, dataDir, settingsPath: path.join(dataDir, "settings.json"), provider } as HenryConfig;
  const attempts: Harness["attempts"] = [];
  const notified: string[] = [];
  const deps: ProviderRunnerDeps = {
    execute: async (_command, args, _cwd, executed) => {
      attempts.push({ provider: executed, args });
      return run({ provider: executed, response: "done", ...(script[executed]?.() ?? {}) });
    },
    notify: async (message) => { notified.push(message); },
  };
  const admission = new AdmissionController({ pressureTtlMs: 0, samplePressure: async () => "ok" });
  return { runner: new ProviderRunner(config, activity, admission, deps), attempts, notified, dataDir, activity };
}

/* ---------------------------------------------------------------- auth */

test("Claude CLI logout and expiry wordings are auth failures", () => {
  for (const text of [
    "Not logged in · Please run /login",
    "OAuth token has expired. Please obtain a new token or refresh your existing token.",
    "Invalid API key · Please run /login",
    'API Error: 401 {"type":"error","error":{"type":"authentication_error","message":"OAuth token has expired."}} · Please run /login and some long trailing detail that pushes this past two hundred characters of text, so only the leading signature can match it here',
  ]) assert.equal(isAuthFailureResponse(text), true, text);
  assert.equal(isAuthFailureResponse("Fixed the OAuth flow: the token expired check in auth.ts was inverted, so I flipped it and added a regression test that covers the refresh path, the revoked path, and the clock-skew window. All 41 tests pass and typecheck is clean."), false);
});

test("isAuthFailureRun catches a logged-out claude that exits 1, never a model's own failed reply", () => {
  assert.equal(isAuthFailureRun(run({ provider: "claude", exitCode: 1, response: "Not logged in · Please run /login", error: "Not logged in · Please run /login", events: LOGGED_OUT_EVENTS })), true);
  // Plain text mode (no JSON events): the body is the CLI's own words.
  assert.equal(isAuthFailureRun(run({ provider: "claude", exitCode: 1, response: "Not logged in · Please run /login", error: "Provider exited with code 1" })), true);
  // Codex prints its logout on stderr, which becomes the error.
  assert.equal(isAuthFailureRun(run({ provider: "codex", exitCode: 1, error: "401 Unauthorized" })), true);
  // A failed run whose MODEL text mentions login is not a logout: the evidence is a non-error assistant reply.
  const modelText = [
    stdout({ type: "assistant", message: { content: [{ type: "text", text: "please login" }] } }),
    stdout({ type: "item.completed", item: { type: "agent_message", text: "please login" } }),
  ];
  assert.equal(isAuthFailureRun(run({ provider: "codex", exitCode: 1, response: "please login", error: "Provider exited with code 1", events: modelText })), false);
  assert.equal(isAuthFailureRun(run({ provider: "claude", exitCode: null, response: "Not logged in", error: ENVELOPE_TIMEOUT_ERROR })), false);
});

test("a logged-out claude (exit 1) parks claude, names `claude auth login`, and fails over", async () => {
  const h = await harness({
    claude: () => ({ exitCode: 1, response: "Not logged in · Please run /login", error: "Not logged in · Please run /login", events: LOGGED_OUT_EVENTS }),
  });
  const result = await h.runner.run("hello");
  assert.deepEqual(h.attempts.map((attempt) => attempt.provider), ["claude", "codex"]);
  assert.equal(result.provider, "codex");
  assert.equal(failoverInfo(result)?.from, "claude");
  assert.match(failoverInfo(result)?.reason ?? "", /claude auth login/);
  assert.doesNotMatch(failoverInfo(result)?.reason ?? "", /codex login/, "the relogin hint names the provider that is logged out");
  const parked = new ProviderLimitLedger(path.join(h.dataDir, "provider-limits.json")).entry("claude");
  assert.equal(parked?.kind, "auth", "a short auth cooldown, not a quota park");
  assert.equal(h.notified.length, 1);
  assert.match(h.notified[0], /claude auth login/);
  assert.deepEqual(RELOGIN_COMMAND, { codex: "codex login", claude: "claude auth login" });
});

test("a writable claude run whose token expired after it ran tools is not re-run on codex", async () => {
  const midRun = [
    stdout({ type: "assistant", message: { content: [{ type: "tool_use", name: "Edit", input: {} }] } }),
    stdout({ type: "result", is_error: true, result: "OAuth token has expired. Please run /login" }),
  ];
  const h = await harness({ claude: () => ({ exitCode: 1, response: "OAuth token has expired. Please run /login", events: midRun }) });
  const result = await h.runner.run("refactor the module");
  assert.deepEqual(h.attempts.map((attempt) => attempt.provider), ["claude"]);
  assert.equal(result.provider, "claude");
  assert.match(result.error ?? "", /claude auth login/);
  assert.equal(new ProviderLimitLedger(path.join(h.dataDir, "provider-limits.json")).entry("claude")?.kind, "auth");
});

test("a claude is_error result on exit 0 is never returned as an answer", async () => {
  const errored = [stdout({ type: "result", is_error: true, result: "Execution error" })];
  const h = await harness({ claude: () => ({ exitCode: 0, response: "Execution error", error: "Execution error", events: errored }) });
  const result = await h.runner.run("look something up", { readOnly: true });
  assert.deepEqual(h.attempts.map((attempt) => attempt.provider), ["claude", "codex"], "a read-only run fails over");
  assert.equal(result.provider, "codex");
});

test("ranTools sees Claude tool_use blocks and Codex tool items, not text", () => {
  assert.equal(ranTools([stdout({ type: "assistant", message: { content: [{ type: "text", text: "hi" }] } })]), false);
  assert.equal(ranTools([stdout({ type: "assistant", message: { content: [{ type: "tool_use", name: "Bash" }] } })]), true);
  assert.equal(ranTools([stdout({ type: "item.started", item: { type: "command_execution" } })]), true);
  assert.equal(ranTools([stdout({ type: "item.completed", item: { type: "agent_message", text: "x" } })]), false);
});

/* -------------------------------------------------------------- limits */

const rateEvent = (status: string, resetsAt = 1_791_153_600) => stdout({
  type: "rate_limit_event", rate_limit_info: { status, resetsAt, rateLimitType: "five_hour" },
});

test("claudeRateLimit reads the last rate_limit_event and converts epoch seconds", () => {
  assert.equal(claudeRateLimit([]), undefined);
  assert.deepEqual(claudeRateLimit([rateEvent("allowed"), rateEvent("rejected", 1_791_200_000)]), {
    status: "rejected", resetsAt: new Date(1_791_200_000 * 1000).toISOString(), rateLimitType: "five_hour",
  });
});

test("a rejected rate_limit_event is limit evidence with the CLI's exact reset", () => {
  const now = new Date(1_791_150_000 * 1000);
  const detection = detectRunLimit({ response: "", error: "Provider exited with code 1", events: [rateEvent("rejected")] }, now);
  assert.equal(detection.limited, true);
  assert.equal(detection.matched, "claude-rate-limit-event");
  assert.equal(detection.resetAt, new Date(1_791_153_600 * 1000).toISOString());
  // Wording that matched but named no time picks up the event's reset.
  const worded = detectRunLimit({ response: "", error: "Claude usage limit reached", events: [rateEvent("rejected")] }, now);
  assert.equal(worded.matched, "usage-limit");
  assert.equal(worded.resetAt, new Date(1_791_153_600 * 1000).toISOString());
  // An "allowed" event on an ordinary failure is not a limit.
  assert.equal(detectRunLimit({ response: "", error: "TypeError: x is undefined", events: [rateEvent("allowed")] }, now).limited, false);
  assert.equal(detectRunLimit({ response: "", error: "TypeError", events: [rateEvent("allowed_warning")] }, now).limited, false);
});

/* ----------------------------------------------------------- streaming */

test("claudeAssistantText falls back to whole messages and never doubles partial deltas", () => {
  const events = [
    stdout({ type: "stream_event", event: { type: "content_block_delta", delta: { type: "text_delta", text: "Hel" } } }),
    stdout({ type: "stream_event", event: { type: "content_block_delta", delta: { type: "text_delta", text: "lo" } } }),
    stdout({ type: "assistant", message: { content: [{ type: "text", text: "Hello" }] } }),
    stdout({ type: "assistant", message: { content: [{ type: "tool_use", name: "Read" }] } }),
    stdout({ type: "assistant", message: { content: [{ type: "text", text: "Done." }] } }),
  ];
  assert.equal(claudeAssistantText(events), "Hello\n\nDone.");
});

test("execute() takes a claude stream-json answer from its result event, partial deltas and all", async (t) => {
  const dir = await fs.mkdtemp(path.join(os.tmpdir(), "henry-claude-stream-"));
  t.after(() => fs.rm(dir, { recursive: true, force: true }));
  const lines = [
    { type: "system", subtype: "init" },
    { type: "stream_event", event: { type: "content_block_delta", delta: { type: "text_delta", text: "Hi " } } },
    { type: "stream_event", event: { type: "content_block_delta", delta: { type: "text_delta", text: "there" } } },
    { type: "assistant", message: { content: [{ type: "text", text: "Hi there" }] } },
    { type: "result", subtype: "success", is_error: false, result: "Hi there" },
  ];
  const script = path.join(dir, "fake-claude.mjs");
  await fs.writeFile(script, lines.map((line) => `console.log(${JSON.stringify(JSON.stringify(line))});`).join("\n"));
  const result = await execute(process.execPath, [script], dir, "claude", { timeoutMs: 20_000 });
  assert.equal(result.response, "Hi there");
  assert.equal(result.error, undefined);
  assert.ok(result.firstTextMs !== null, "deltas count as first text");
});

test("dashboard stream: partial deltas stream verbatim and the repeating whole message is skipped", () => {
  const written: Array<{ event: string; text: string }> = [];
  const handler = chatStreamHandler((event, data) => written.push({ event, text: (data as { text: string }).text }), undefined);
  const delta = (text: string) => stdout({ type: "stream_event", event: { type: "content_block_delta", delta: { type: "text_delta", text } } });
  handler(stdout({ type: "stream_event", event: { type: "message_start" } }));
  handler(delta("Let me "));
  handler(delta("check."));
  handler(stdout({ type: "assistant", message: { content: [{ type: "text", text: "Let me check." }] } }));
  handler(stdout({ type: "assistant", message: { content: [{ type: "tool_use", name: "Bash" }] } }));
  handler(stdout({ type: "stream_event", event: { type: "message_start" } }));
  handler(delta("All clean."));
  handler(stdout({ type: "assistant", message: { content: [{ type: "text", text: "All clean." }] } }));
  const tokens = written.filter((entry) => entry.event === "token").map((entry) => entry.text).join("");
  assert.equal(tokens, "Let me check.\n\nAll clean.", "no doubled text, no newline per delta, a break between messages");
  // Without partials, whole messages still stream exactly as before.
  const plain: string[] = [];
  const plainHandler = chatStreamHandler((_event, data) => plain.push((data as { text: string }).text), undefined);
  plainHandler(stdout({ type: "assistant", message: { content: [{ type: "text", text: "Whole answer." }] } }));
  assert.deepEqual(plain, ["Whole answer.\n"]);
});

test("dashboard voice stream: a spoken fence in a LATER claude message is still cut out", () => {
  const written: Array<{ event: string; text: string }> = [];
  const handler = chatStreamHandler(
    (event, data) => written.push({ event, text: (data as { text: string }).text }),
    { privateMode: false, allowWrites: false } as Parameters<typeof chatStreamHandler>[1],
  );
  const delta = (text: string) => stdout({ type: "stream_event", event: { type: "content_block_delta", delta: { type: "text_delta", text } } });
  handler(stdout({ type: "stream_event", event: { type: "message_start" } }));
  handler(delta("Checking your calendar."));
  handler(stdout({ type: "stream_event", event: { type: "message_start" } }));
  for (const chunk of ["```spo", "ken\nYou are free ", "at three.\n```", "\nFull answer here."]) handler(delta(chunk));
  const spoken = written.filter((entry) => entry.event === "spoken").map((entry) => entry.text);
  const tokens = written.filter((entry) => entry.event === "token").map((entry) => entry.text).join("");
  assert.equal(spoken.length, 1);
  assert.match(spoken[0], /free at three/);
  assert.doesNotMatch(tokens, /```spoken|free at three/);
  assert.match(tokens, /Checking your calendar\.\n\n\nFull answer here\./);
});

/* -------------------------------------------------- lean and connectors */

test("a lean gmail connector run stays lean because it always carries an MCP config (Henry-owned by default)", async () => {
  const h = await harness({}, "claude");
  await fs.writeFile(path.join(h.dataDir, CAPABILITY_FILE), JSON.stringify({
    claude: { gmail: { status: "connected", tools: ["mcp__claude_ai_Gmail__search_threads"], checkedAt: "2026-10-04T00:00:00.000Z" } },
  }));
  await h.runner.run("triage", { provider: "claude", pin: "hard", connector: "gmail", readOnly: true, lean: true });
  const first = h.attempts[0].args;
  assert.deepEqual(first.slice(first.indexOf("--mcp-config"), first.indexOf("--mcp-config") + 3),
    ["--mcp-config", path.join(h.dataDir, CLAUDE_GMAIL_MCP_FILE), "--strict-mcp-config"], "the Henry-owned Gmail server is loaded");
  assert.ok(first.includes("--setting-sources"));
  await h.runner.run("triage", { provider: "claude", pin: "hard", connector: "gmail", readOnly: true, lean: true, mcpConfigPath: "/tmp/gmail.mcp.json" });
  const args = h.attempts[1].args;
  assert.deepEqual(args.slice(args.indexOf("--mcp-config"), args.indexOf("--mcp-config") + 3), ["--mcp-config", "/tmp/gmail.mcp.json", "--strict-mcp-config"]);
  assert.ok(args.includes("--setting-sources"));
});

test("a lean schema run without MCP never overwrites the Gmail capability proof", async () => {
  const proof = { claude: { gmail: { status: "connected", tools: ["mcp__claude_ai_Gmail__search_threads"], checkedAt: "2026-10-04T00:00:00.000Z" } } };
  const leanInit = [stdout({ type: "system", subtype: "init", tools: ["Read"], mcp_servers: [] }), stdout({ type: "result", is_error: false, result: "{}" })];
  const h = await harness({ claude: () => ({ response: "{}", events: leanInit }) });
  await fs.writeFile(path.join(h.dataDir, CAPABILITY_FILE), JSON.stringify(proof));
  const schema = path.join(h.dataDir, "x.schema.json");
  await fs.writeFile(schema, JSON.stringify({ type: "object" }));
  await h.runner.run("classify", { provider: "claude", lean: true, outputSchemaPath: schema, readOnly: true });
  assert.deepEqual(JSON.parse(await fs.readFile(path.join(h.dataDir, CAPABILITY_FILE), "utf8")), proof);
  // An ordinary chat run does not rewrite the proof either (it never did before stream-json).
  await h.runner.run("hello", { provider: "claude" });
  assert.deepEqual(JSON.parse(await fs.readFile(path.join(h.dataDir, CAPABILITY_FILE), "utf8")), proof);
});

/* ------------------------------------------------------------------ env */

test("safeEnvironment passes Claude's profile and OAuth token through only for claude, only when set", () => {
  const saved = { dir: process.env.CLAUDE_CONFIG_DIR, token: process.env.CLAUDE_CODE_OAUTH_TOKEN };
  try {
    delete process.env.CLAUDE_CONFIG_DIR;
    delete process.env.CLAUDE_CODE_OAUTH_TOKEN;
    assert.equal("CLAUDE_CONFIG_DIR" in safeEnvironment("claude"), false);
    process.env.CLAUDE_CONFIG_DIR = "/tmp/claude-profile";
    process.env.CLAUDE_CODE_OAUTH_TOKEN = "placeholder-token";
    const claude = safeEnvironment("claude");
    assert.equal(claude.CLAUDE_CONFIG_DIR, "/tmp/claude-profile");
    assert.equal(claude.CLAUDE_CODE_OAUTH_TOKEN, "placeholder-token");
    const codex = safeEnvironment("codex");
    assert.equal(codex.CLAUDE_CODE_OAUTH_TOKEN, undefined, "never handed to the other CLI");
  } finally {
    if (saved.dir === undefined) delete process.env.CLAUDE_CONFIG_DIR; else process.env.CLAUDE_CONFIG_DIR = saved.dir;
    if (saved.token === undefined) delete process.env.CLAUDE_CODE_OAUTH_TOKEN; else process.env.CLAUDE_CODE_OAUTH_TOKEN = saved.token;
  }
});
