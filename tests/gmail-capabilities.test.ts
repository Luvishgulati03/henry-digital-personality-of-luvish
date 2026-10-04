/**
 * Gmail on Claude: the Henry-owned MCP config, the headless capability proof, access levels
 * (read / draft / send), the hard send pin, and the deny lists every non-send run carries.
 * No test here spawns a real CLI or MCP server; nothing is ever sent.
 */
import test from "node:test";
import assert from "node:assert/strict";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { randomUUID } from "node:crypto";
import { ActivityLog } from "../src/activity.ts";
import type { HenryConfig } from "../src/config.ts";
import { AdmissionController } from "../src/orchestration/admission.ts";
import {
  CAPABILITY_FILE,
  CLAUDE_GMAIL_MCP_FILE,
  CLAUDE_GMAIL_SEND_FALLBACK,
  GMAIL_MCP_PACKAGE,
  GMAIL_SEND_ROLE,
  claudeGmailDeniedTools,
  claudeGmailMcpConfig,
  claudeGmailSendTools,
  ensureClaudeGmailMcpConfig,
  gmailAccessFor,
  gmailToolAccess,
  readCapabilities,
  recordClaudeInit,
  type ConnectorCapability,
} from "../src/providers/capabilities.ts";
import {
  CLAUDE_READ_ONLY_BASH, CLAUDE_READ_ONLY_BASH_DENY, CLAUDE_READ_ONLY_TOOLS, CLAUDE_WRITE_TOOLS,
  ProviderRunner, claudeArgs, type RunOptions,
} from "../src/providers/runner.ts";
import type { ProviderEvent, ProviderName, RunResult } from "../src/types.ts";

delete process.env.HENRY_VOICE_TURN;

/** The local Gmail MCP server's tools as Claude names them under the Henry-owned "gmail" server. */
const LOCAL_GMAIL_TOOLS = [
  "send_email", "draft_email", "read_email", "search_emails", "modify_email", "delete_email",
  "list_email_labels", "batch_modify_emails", "batch_delete_emails", "create_label", "update_label",
  "delete_label", "get_or_create_label", "create_filter", "list_filters", "get_filter", "delete_filter",
  "create_filter_from_template", "download_attachment",
].map((tool) => `mcp__gmail__${tool}`);

const CONNECTED: ConnectorCapability = { status: "connected", tools: LOCAL_GMAIL_TOOLS, checkedAt: "2026-10-01T00:00:00.000Z", server: "gmail" };

function tmp(prefix: string): string {
  return fs.mkdtempSync(path.join(os.tmpdir(), prefix));
}

function initEvent(servers: Array<{ name: string; status: string }>, tools: string[]): ProviderEvent {
  return { timestamp: new Date().toISOString(), stream: "stdout", text: "{}", parsed: { type: "system", subtype: "init", mcp_servers: servers, tools } };
}

const flag = (args: string[], name: string): string | undefined => {
  const index = args.indexOf(name);
  return index === -1 ? undefined : args[index + 1];
};
const list = (args: string[], name: string): string[] => (flag(args, name) ?? "").split(",").filter(Boolean);

/* ---------------- the Henry-owned MCP config ---------------- */

test("claudeGmailMcpConfig registers only the local Gmail server's launch command — no env, no secrets, no paths", () => {
  const config = claudeGmailMcpConfig();
  assert.deepEqual(config, { mcpServers: { gmail: { type: "stdio", command: "npx", args: [GMAIL_MCP_PACKAGE] } } });
  const text = JSON.stringify(config);
  assert.doesNotMatch(text, /env|token|secret|key|credential|\/Users\/|\/home\//i);
});

test("ensureClaudeGmailMcpConfig writes the config 0600 into the data dir, idempotently, and repairs its mode", () => {
  const dataDir = path.join(tmp("henry-gmail-mcp-"), "data");
  const written = ensureClaudeGmailMcpConfig(dataDir);
  assert.equal(written, path.join(dataDir, CLAUDE_GMAIL_MCP_FILE));
  assert.deepEqual(JSON.parse(fs.readFileSync(written!, "utf8")), claudeGmailMcpConfig());
  assert.equal(fs.statSync(written!).mode & 0o777, 0o600);
  fs.chmodSync(written!, 0o644);
  assert.equal(ensureClaudeGmailMcpConfig(dataDir), written);
  assert.equal(fs.statSync(written!).mode & 0o777, 0o600, "a loosened mode is tightened again");
});

test("ensureClaudeGmailMcpConfig fails soft (undefined) when the data dir cannot be written", () => {
  const blocker = path.join(tmp("henry-gmail-mcp-blocked-"), "not-a-dir");
  fs.writeFileSync(blocker, "x");
  assert.equal(ensureClaudeGmailMcpConfig(blocker), undefined);
});

/* ---------------- the headless proof ---------------- */

test("recordClaudeInit prefers the Henry-owned server and keeps only its tools", () => {
  const file = path.join(tmp("henry-caps-"), CAPABILITY_FILE);
  const proven = recordClaudeInit(file, [initEvent(
    [{ name: "claude.ai Gmail", status: "needs-auth" }, { name: "gmail", status: "connected" }],
    ["Read", ...LOCAL_GMAIL_TOOLS, "mcp__claude_ai_Gmail__authenticate"],
  )], new Date("2026-10-01T00:00:00.000Z"));
  assert.deepEqual(proven, CONNECTED);
  assert.deepEqual(readCapabilities(file).claude?.gmail, CONNECTED);
});

test("recordClaudeInit records a failed local server as failed (fail closed)", () => {
  const file = path.join(tmp("henry-caps-"), CAPABILITY_FILE);
  const proven = recordClaudeInit(file, [initEvent([{ name: "gmail", status: "failed" }, { name: "claude.ai Gmail", status: "needs-auth" }], ["Read"])]);
  assert.equal(proven?.status, "failed");
  assert.equal(proven?.server, "gmail");
  assert.equal(gmailToolAccess(proven, "read"), undefined);
});

test("a run that never loaded the Henry-owned server does not overwrite its evidence", () => {
  const file = path.join(tmp("henry-caps-"), CAPABILITY_FILE);
  fs.writeFileSync(file, JSON.stringify({ claude: { gmail: CONNECTED } }));
  const chat = recordClaudeInit(file, [initEvent([{ name: "claude.ai Gmail", status: "needs-auth" }], [])]);
  assert.equal(chat?.status, "needs-auth", "this run's own evidence is still returned");
  assert.deepEqual(readCapabilities(file).claude?.gmail, CONNECTED, "but the cache keeps the Gmail-run proof");
  recordClaudeInit(file, [initEvent([{ name: "gmail", status: "failed" }], [])]);
  assert.equal(readCapabilities(file).claude?.gmail?.status, "failed", "a run that loaded the server does overwrite it");
});

/* ---------------- access levels ---------------- */

test("gmailAccessFor: send only for the approved-send role on a writable, non-voice Gmail run", () => {
  assert.equal(gmailAccessFor({}), undefined);
  assert.equal(gmailAccessFor({ connector: "gmail", readOnly: true, role: GMAIL_SEND_ROLE }), "read");
  assert.equal(gmailAccessFor({ connector: "gmail", readOnly: false, role: "draft-replies" }), "draft");
  assert.equal(gmailAccessFor({ connector: "gmail", readOnly: false }), "draft");
  assert.equal(gmailAccessFor({ connector: "gmail", readOnly: false, role: GMAIL_SEND_ROLE }), "send");
  assert.equal(gmailAccessFor({ connector: "gmail", readOnly: false, role: GMAIL_SEND_ROLE }, { voiceTurn: true }), "draft");
});

test("gmailToolAccess: read gets no mutating/delivering tool, draft adds only drafts, send adds only the plain send", () => {
  const read = gmailToolAccess(CONNECTED, "read");
  assert.deepEqual(read?.allowed, ["mcp__gmail__read_email", "mcp__gmail__search_emails"]);
  const draft = gmailToolAccess(CONNECTED, "draft");
  assert.deepEqual(draft?.allowed, [...read!.allowed, "mcp__gmail__draft_email"]);
  assert.ok(draft?.denied.includes("mcp__gmail__send_email"));
  const send = gmailToolAccess(CONNECTED, "send");
  assert.deepEqual(send?.allowed, [...read!.allowed, "mcp__gmail__send_email"]);
  for (const tool of ["draft_email", "delete_email", "modify_email", "create_filter", "create_filter_from_template", "batch_delete_emails", "download_attachment"]) {
    assert.ok(send?.denied.includes(`mcp__gmail__${tool}`), `send run denies ${tool}`);
  }
});

test("gmailToolAccess: unproven, unconnected, or send-less connectors are unusable", () => {
  assert.equal(gmailToolAccess(undefined, "send"), undefined);
  assert.equal(gmailToolAccess({ ...CONNECTED, status: "failed" }, "read"), undefined);
  const readOnlyServer = { ...CONNECTED, tools: ["mcp__gmail__read_email", "mcp__gmail__search_emails"] };
  assert.ok(gmailToolAccess(readOnlyServer, "read"));
  assert.equal(gmailToolAccess(readOnlyServer, "send"), undefined, "no send tool → an approved send fails closed");
});

test("claudeGmailSendTools: probed delivering tools plus the static fallback; empty cache still denies the fallback", () => {
  assert.deepEqual(claudeGmailSendTools(undefined), CLAUDE_GMAIL_SEND_FALLBACK);
  const probed = claudeGmailSendTools({ ...CONNECTED, tools: [...LOCAL_GMAIL_TOOLS, "mcp__gmail__forward_email"] });
  for (const tool of ["mcp__gmail__send_email", "mcp__gmail__forward_email", "mcp__gmail__create_filter", "mcp__claude_ai_Gmail__send_message"]) {
    assert.ok(probed.includes(tool), tool);
  }
  assert.ok(!probed.some((tool) => /read_email|search_emails|draft_email/.test(tool)));
});

test("claudeGmailDeniedTools: every non-send run denies delivery; the send run denies only what it may not use", () => {
  for (const access of [undefined, "read", "draft"] as const) {
    const denied = claudeGmailDeniedTools(undefined, access);
    assert.ok(denied.includes("mcp__gmail__send_email"), `${access ?? "no connector"}: send denied with an empty cache`);
  }
  const send = gmailToolAccess(CONNECTED, "send")!;
  const denied = claudeGmailDeniedTools(CONNECTED, "send", send);
  assert.deepEqual(denied, send.denied);
  assert.ok(!denied.includes("mcp__gmail__send_email"));
});

test("claudeArgs: --mcp-config sits after the prompt, loads strictly, and is always followed by another flag", () => {
  for (const options of [{ readOnly: true }, { readOnly: false }, { exactTools: true, allowedTools: ["mcp__gmail__send_email"] }]) {
    const args = claudeArgs("hello", { ...options, mcpConfigPath: "/tmp/x.json" });
    const index = args.indexOf("--mcp-config");
    assert.ok(index > args.indexOf("hello"));
    assert.equal(args[index + 1], "/tmp/x.json");
    assert.equal(args[index + 2], "--strict-mcp-config", "the variadic flag cannot swallow anything after it");
  }
  assert.ok(!claudeArgs("hello", {}).includes("--mcp-config"));
});

test("claudeArgs: an exactTools run allows only its own list — no read toolset, read-only shell, or web", () => {
  const args = claudeArgs("send", { exactTools: true, readOnly: true, allowedTools: ["mcp__gmail__read_email", "mcp__gmail__send_email"], disallowedTools: ["mcp__gmail__draft_email"] });
  assert.equal(flag(args, "--permission-mode"), "dontAsk");
  assert.deepEqual(list(args, "--allowedTools"), ["mcp__gmail__read_email", "mcp__gmail__send_email"]);
  assert.deepEqual(list(args, "--disallowedTools"), [...CLAUDE_WRITE_TOOLS, "Bash", "mcp__gmail__draft_email"]);
  assert.ok(!args.includes("--dangerously-skip-permissions"));
  const empty = claudeArgs("send", { exactTools: true });
  assert.ok(!empty.includes("--allowedTools"), "no allowlist at all: dontAsk denies every tool");
});

/* ---------------- the runner ---------------- */

interface Attempt { provider: ProviderName; args: string[]; options: RunOptions }

function harness(provider: ProviderName, capability?: ConnectorCapability, settings?: unknown) {
  const root = tmp("henry-gmail-runner-");
  const dataDir = path.join(root, "data");
  fs.mkdirSync(dataDir, { recursive: true });
  if (capability) fs.writeFileSync(path.join(dataDir, CAPABILITY_FILE), JSON.stringify({ claude: { gmail: capability } }));
  if (settings) fs.writeFileSync(path.join(dataDir, "settings.json"), JSON.stringify(settings));
  const activity = new ActivityLog(path.join(dataDir, "activity.jsonl"));
  const config = { rootDir: root, dataDir, settingsPath: path.join(dataDir, "settings.json"), provider } as HenryConfig;
  const attempts: Attempt[] = [];
  const runner = new ProviderRunner(config, activity, new AdmissionController({ pressureTtlMs: 0, samplePressure: async () => "ok" }), {
    execute: async (_command, args, _cwd, which, options = {}) => {
      attempts.push({ provider: which, args, options });
      return { runId: randomUUID(), provider: which, response: '{"sent":true,"messageId":"m","error":null}', exitCode: 0, durationMs: 1, events: [] } satisfies RunResult;
    },
    now: () => new Date(),
    notify: async () => undefined,
  });
  return { runner, attempts, activity, dataDir };
}

const SEND_RUN: RunOptions = { provider: "claude", pin: "hard", connector: "gmail", readOnly: false, role: GMAIL_SEND_ROLE };

test("runner: a Claude Gmail run loads the Henry-owned MCP config; a non-connector run does not", async () => {
  const { runner, attempts, activity, dataDir } = harness("claude", CONNECTED);
  await activity.init();
  assert.equal(runner.primaryProvider(), "claude");
  await runner.run("scan", { connector: "gmail", readOnly: true, role: "mailwatch" });
  await runner.run("hi");
  await runner.run("scan", { connector: "gmail", readOnly: true, mcpConfigPath: "/custom/mcp.json" });
  const configPath = path.join(dataDir, CLAUDE_GMAIL_MCP_FILE);
  assert.equal(flag(attempts[0].args, "--mcp-config"), configPath);
  assert.equal(fs.statSync(configPath).mode & 0o777, 0o600);
  assert.ok(!attempts[1].args.includes("--mcp-config"));
  assert.equal(flag(attempts[2].args, "--mcp-config"), "/custom/mcp.json", "an explicit path wins");
});

test("runner: an approved send on Claude is hard-pinned, dontAsk, and allowed exactly read + send", async () => {
  const { runner, attempts, activity } = harness("claude", CONNECTED, { providers: { fallback: true, fallbackPinned: true } });
  await activity.init();
  await runner.run("send it", SEND_RUN);
  assert.deepEqual(attempts.map((attempt) => attempt.provider), ["claude"]);
  const args = attempts[0].args;
  assert.equal(flag(args, "--permission-mode"), "dontAsk");
  assert.ok(!args.includes("--dangerously-skip-permissions"));
  const allowed = list(args, "--allowedTools");
  assert.ok(allowed.includes("mcp__gmail__send_email"));
  assert.ok(!allowed.some((tool) => /draft|delete|modify|filter|label|Bash|Edit|Write/.test(tool)));
  const denied = list(args, "--disallowedTools");
  assert.ok(denied.includes("Bash") && denied.includes("mcp__gmail__draft_email") && denied.includes("mcp__gmail__create_filter"));
});

/* ---------------- merged argv: WP-A tuning x Gmail access ---------------- */

const READ_ALLOW = [...CLAUDE_READ_ONLY_TOOLS, ...CLAUDE_READ_ONLY_BASH];
const READ_DENY = [...CLAUDE_WRITE_TOOLS, ...CLAUDE_READ_ONLY_BASH_DENY];
const HEAD = (prompt: string) => ["-p", "--model", "sonnet", "--effort", "medium", prompt, "--verbose", "--output-format", "stream-json"];

test("merged argv: a read-only Gmail run unions the read toolset with Gmail read tools and keeps every deny", async () => {
  const { runner, attempts, activity, dataDir } = harness("claude", CONNECTED);
  await activity.init();
  await runner.run("scan", { connector: "gmail", readOnly: true, role: "mailwatch" });
  const read = gmailToolAccess(CONNECTED, "read")!;
  assert.deepEqual(attempts[0].args, [
    ...HEAD("scan"),
    "--mcp-config", path.join(dataDir, CLAUDE_GMAIL_MCP_FILE), "--strict-mcp-config",
    "--permission-mode", "dontAsk",
    "--allowedTools", [...READ_ALLOW, ...read.allowed].join(","),
    "--disallowedTools", [...READ_DENY, ...claudeGmailDeniedTools(CONNECTED, "read", read)].join(","),
  ]);
  const denied = list(attempts[0].args, "--disallowedTools");
  for (const tool of [...READ_DENY, ...read.denied, ...CLAUDE_GMAIL_SEND_FALLBACK]) assert.ok(denied.includes(tool), `${tool} denied`);
  assert.ok(!list(attempts[0].args, "--allowedTools").some((tool) => /send|draft|delete|modify|filter/.test(tool)));
});

test("merged argv: a plain read-only run carries the read-only shell plus the standing Gmail delivery deny", async () => {
  const { runner, attempts, activity } = harness("claude");
  await activity.init();
  await runner.run("look", { readOnly: true, role: "standup-scan" });
  assert.deepEqual(attempts[0].args, [
    ...HEAD("look"),
    "--permission-mode", "dontAsk",
    "--allowedTools", READ_ALLOW.join(","),
    "--disallowedTools", [...READ_DENY, ...CLAUDE_GMAIL_SEND_FALLBACK].join(","),
  ]);
});

test("merged argv: a writable run skips permissions and still denies Gmail delivery", async () => {
  const { runner, attempts, activity } = harness("claude");
  await activity.init();
  await runner.run("fix it", { role: "repl" });
  assert.deepEqual(attempts[0].args, [
    ...HEAD("fix it"),
    "--dangerously-skip-permissions", "--disallowedTools", CLAUDE_GMAIL_SEND_FALLBACK.join(","),
  ]);
});

test("merged argv: an approved send is dontAsk with only the send-access Gmail tools — no read-only shell", async () => {
  const { runner, attempts, activity, dataDir } = harness("claude", CONNECTED);
  await activity.init();
  await runner.run("send it", SEND_RUN);
  const send = gmailToolAccess(CONNECTED, "send")!;
  assert.deepEqual(attempts[0].args, [
    ...HEAD("send it"),
    "--mcp-config", path.join(dataDir, CLAUDE_GMAIL_MCP_FILE), "--strict-mcp-config",
    "--permission-mode", "dontAsk",
    "--allowedTools", send.allowed.join(","),
    "--disallowedTools", [...CLAUDE_WRITE_TOOLS, "Bash", ...send.denied].join(","),
  ]);
  const allowed = list(attempts[0].args, "--allowedTools");
  for (const tool of [...CLAUDE_READ_ONLY_TOOLS, ...CLAUDE_READ_ONLY_BASH]) assert.ok(!allowed.includes(tool), `${tool} not allowed on a send`);
});

test("merged argv: lean + Gmail connector stays lean and still loads the Henry Gmail server strictly", async () => {
  const { runner, attempts, activity, dataDir } = harness("claude", CONNECTED);
  await activity.init();
  await runner.run("scan", { connector: "gmail", readOnly: true, role: "mailwatch", lean: true });
  const args = attempts[0].args;
  const at = args.indexOf("--mcp-config");
  assert.deepEqual(args.slice(at, at + 5), [
    "--mcp-config", path.join(dataDir, CLAUDE_GMAIL_MCP_FILE), "--strict-mcp-config", "--setting-sources", "project,local",
  ]);
  assert.equal(args.filter((arg) => arg === "--strict-mcp-config").length, 1);
  assert.ok(list(args, "--allowedTools").includes("mcp__gmail__search_emails"), "the Gmail read tools are still allowed");
  // A non-connector lean run has no MCP server at all.
  await runner.run("bg", { lean: true });
  assert.ok(!attempts[1].args.includes("--mcp-config") && attempts[1].args.includes("--strict-mcp-config"));
});

test("merged argv: lean on a Gmail run whose config cannot be written is ignored (keeps the operator's servers)", async () => {
  const { runner, attempts, activity, dataDir } = harness("claude", CONNECTED);
  await activity.init();
  // A directory squatting on the config file name makes ensureClaudeGmailMcpConfig fail soft.
  fs.mkdirSync(path.join(dataDir, CLAUDE_GMAIL_MCP_FILE));
  await runner.run("scan", { connector: "gmail", readOnly: true, role: "mailwatch", lean: true });
  const args = attempts[0].args;
  assert.ok(!args.includes("--mcp-config") && !args.includes("--strict-mcp-config") && !args.includes("--setting-sources"));
});

test("runner: an approved send never runs on an unproven Claude connector and never roams to Codex", async () => {
  const { runner, attempts, activity } = harness("claude", undefined, { providers: { fallback: true, fallbackPinned: true } });
  await activity.init();
  const result = await runner.run("send it", SEND_RUN);
  assert.equal(attempts.length, 0, "nothing is spawned");
  assert.match(result.error ?? "", /never been checked/);
  const failed = harness("claude", { ...CONNECTED, status: "failed" });
  await failed.activity.init();
  const refused = await failed.runner.run("send it", SEND_RUN);
  assert.equal(failed.attempts.length, 0);
  assert.match(refused.error ?? "", /reported failed/);
});

test("runner: the send role on a voice turn gets no send tool on Claude", async () => {
  const { runner, attempts, activity } = harness("claude", CONNECTED);
  await activity.init();
  await runner.run("send it", { ...SEND_RUN, voiceTurn: true });
  const args = attempts[0].args;
  assert.ok(!list(args, "--allowedTools").includes("mcp__gmail__send_email"));
  assert.ok(list(args, "--disallowedTools").includes("mcp__gmail__send_email"));
});

test("runner: writable, read-only, scheduled and voice Claude runs all deny Gmail delivery — even with an empty cache", async () => {
  const runs: RunOptions[] = [
    {}, { readOnly: true }, { role: "scheduler" }, { voiceTurn: true },
    { connector: "gmail", readOnly: false, role: "draft-replies" },
  ];
  for (const capability of [undefined, CONNECTED]) {
    const { runner, attempts, activity } = harness("claude", capability);
    await activity.init();
    for (const options of runs) await runner.run("work", options);
    // An unproven connector keeps the Gmail run off Claude entirely (it lands on Codex).
    assert.equal(attempts[attempts.length - 1].provider, capability ? "claude" : "codex");
    attempts.filter((attempt) => attempt.provider === "claude").forEach((attempt, index) => {
      const denied = list(attempt.args, "--disallowedTools");
      for (const tool of ["mcp__gmail__send_email", "mcp__claude_ai_Gmail__send_message"]) {
        assert.ok(denied.includes(tool), `${capability ? "probed" : "empty cache"} run ${index}: ${tool} denied`);
      }
      assert.ok(!list(attempt.args, "--allowedTools").some((tool) => /send/.test(tool)));
    });
    if (capability) {
      const drafting = attempts[attempts.length - 1];
      assert.ok(drafting.args.includes("--dangerously-skip-permissions"));
      assert.ok(!list(drafting.args, "--disallowedTools").includes("mcp__gmail__draft_email"), "drafting still drafts");
    }
  }
});

test("runner: Codex approved sends keep their hard pin and never receive Claude tool flags", async () => {
  const { runner, attempts, activity } = harness("codex", CONNECTED, { providers: { fallback: true, fallbackPinned: true } });
  await activity.init();
  await runner.run("send it", { ...SEND_RUN, provider: "codex" });
  assert.deepEqual(attempts.map((attempt) => attempt.provider), ["codex"]);
  assert.ok(!attempts[0].args.includes("--mcp-config"));
});
