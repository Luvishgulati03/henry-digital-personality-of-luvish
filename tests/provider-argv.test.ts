import test from "node:test";
import assert from "node:assert/strict";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import {
  ProviderRunner, buildProviderArgs, claudeArgs, codexArgs, compactSchema, finalClaudeResult, finalCodexAgentMessage,
} from "../src/providers/runner.ts";
import { CLAUDE_GMAIL_SEND_FALLBACK } from "../src/providers/capabilities.ts";
import { ActivityLog } from "../src/activity.ts";
import { AdmissionController } from "../src/orchestration/admission.ts";
import { loadConfig } from "../src/config.ts";
import type { DispatchTier, ProviderName } from "../src/types.ts";

/**
 * THE ARGV PINS.
 *
 * Henry is agentic by design: its brain runs CLI commands and edits files on Luvish's machine,
 * and that is the product. The argv each provider CLI is spawned with is therefore load-bearing
 * — `--dangerously-skip-permissions` on claude, `danger-full-access` on codex unless the caller
 * asked for `readOnly`.
 *
 * This file pins that shape BYTE-FOR-BYTE, across every tier, session and model combination
 * either builder can produce, and end-to-end through `run()` against a stand-in executable on
 * PATH. A change to the spawn shape has to be a deliberate edit here, never a side effect.
 */

const TIERS: (DispatchTier | undefined)[] = [undefined, "t0", "t1", "t2"];
const PROVIDERS: ProviderName[] = ["codex", "claude"];
const SESSIONS = [undefined, { id: "s-1", fresh: true }, { id: "s-2", fresh: false }];

interface Shape { label: string; provider: ProviderName; args: string[] }

/** Every argv shape either builder can produce, across readOnly too. */
function everyArgv(): Shape[] {
  const out: Shape[] = [];
  for (const provider of PROVIDERS)
    for (const readOnly of [false, true])
      for (const tier of TIERS)
        for (const session of SESSIONS)
          for (const model of [undefined, "some-model"])
            out.push({
              label: `${provider} readOnly=${readOnly} tier=${tier ?? "none"} session=${session ? (session.fresh ? "fresh" : "resume") : "none"} model=${model ?? "default"}`,
              provider,
              args: buildProviderArgs(provider, "hello", {
                readOnly, tier, session, codexModel: model, claudeModel: model,
              }),
            });
  return out;
}

// ---------------------------------------------------------------------------
// The builders, verbatim.
// ---------------------------------------------------------------------------

test("claude argv is the prompt then --dangerously-skip-permissions", () => {
  // This is the argv Henry's brain has always spawned, and it is how Henry edits files on
  // Luvish's machine.
  assert.deepEqual(claudeArgs("do the thing"), ["-p", "do the thing", "--dangerously-skip-permissions"]);
  assert.deepEqual(
    claudeArgs("p", { tier: "t2", model: "sonnet", session: { id: "abc", fresh: false } }),
    ["-p", "--model", "opus", "--resume", "abc", "p", "--dangerously-skip-permissions"],
  );
});

test("claude argv pins the model and session flags", () => {
  assert.deepEqual(claudeArgs("p", { tier: "t0" }), ["-p", "--model", "haiku", "p", "--dangerously-skip-permissions"]);
  assert.deepEqual(claudeArgs("p", { tier: "t2" }), ["-p", "--model", "opus", "p", "--dangerously-skip-permissions"]);
  assert.deepEqual(
    claudeArgs("p", { model: "sonnet", session: { id: "abc", fresh: true } }),
    ["-p", "--model", "sonnet", "--session-id", "abc", "p", "--dangerously-skip-permissions"],
  );
});

/**
 * Which model serves a tier is a DEPLOYMENT decision on both seats. Codex has always taken
 * its tier models from config; Claude's were literals, so moving the brain back to the Claude
 * seat would have meant editing code. These pin the symmetry — and that the defaults still
 * reproduce the long-standing haiku/opus behaviour when a deployment names nothing.
 */
test("claude tier models come from config, defaulting to the historical haiku/opus", () => {
  assert.deepEqual(
    claudeArgs("p", { tier: "t0", t0Model: "haiku-4-5" }),
    ["-p", "--model", "haiku-4-5", "p", "--dangerously-skip-permissions"],
  );
  assert.deepEqual(
    claudeArgs("p", { tier: "t2", t2Model: "opus-4-8" }),
    ["-p", "--model", "opus-4-8", "p", "--dangerously-skip-permissions"],
  );
  // Unset → exactly what Henry spawned before the tier models became configurable.
  assert.deepEqual(claudeArgs("p", { tier: "t0" }), ["-p", "--model", "haiku", "p", "--dangerously-skip-permissions"]);
  assert.deepEqual(claudeArgs("p", { tier: "t2" }), ["-p", "--model", "opus", "p", "--dangerously-skip-permissions"]);
  // A t2 override must not bleed into t0, and a t1 turn still defers to the CLI default.
  assert.deepEqual(
    claudeArgs("p", { tier: "t0", t0Model: "haiku-4-5", t2Model: "opus-4-8" }),
    ["-p", "--model", "haiku-4-5", "p", "--dangerously-skip-permissions"],
  );
  assert.deepEqual(claudeArgs("p", { t0Model: "haiku-4-5", t2Model: "opus-4-8" }), ["-p", "p", "--dangerously-skip-permissions"]);
});

test("buildProviderArgs carries the claude tier models through", () => {
  assert.deepEqual(
    buildProviderArgs("claude", "p", { readOnly: false, tier: "t2", claudeT0Model: "haiku-4-5", claudeT2Model: "opus-4-8" }),
    ["-p", "--model", "opus-4-8", "p", "--dangerously-skip-permissions"],
  );
  // The codex seat is unaffected by claude's tier config.
  assert.ok(!buildProviderArgs("codex", "p", { readOnly: false, tier: "t2", claudeT2Model: "opus-4-8" }).includes("opus-4-8"));
});

test("codex argv sandbox follows readOnly, and nothing else", () => {
  assert.deepEqual(codexArgs("p", { readOnly: false }), [
    "exec", "--json", "--ephemeral", "--sandbox", "danger-full-access",
    "-c", 'approval_policy="never"', "-c", 'model_reasoning_effort="low"', "--skip-git-repo-check", "p",
  ]);
  assert.deepEqual(codexArgs("p", { readOnly: true }), [
    "exec", "--json", "--ephemeral", "--sandbox", "read-only",
    "-c", 'approval_policy="never"', "-c", 'model_reasoning_effort="low"', "--skip-git-repo-check", "p",
  ]);
  // The operator's own environment is never stripped out from under a run.
  const args = codexArgs("p", { readOnly: false });
  assert.ok(!args.includes("--ignore-user-config"), "a run keeps the operator's config");
  assert.ok(!args.includes("--ignore-rules"), "a run keeps execpolicy rules");
  assert.ok(!args.join(" ").includes("tools.web_search"), "a run does not touch web_search");
});

test("codex argv keeps its tier and session behaviour", () => {
  assert.deepEqual(codexArgs("p", { tier: "t0" }).slice(0, 4), ["exec", "-m", "gpt-5.5", "--json"]);
  assert.ok(codexArgs("p", { tier: "t2" }).join(" ").includes('model_reasoning_effort="high"'));
  const resumed = codexArgs("p", { session: { id: "thread-1", fresh: false } });
  assert.deepEqual(resumed.slice(0, 3), ["exec", "resume", "--json"]);
  assert.ok(resumed.includes('sandbox_mode="danger-full-access"'), "resume preserves the writable sandbox through config");
  assert.equal(resumed.at(-2), "thread-1", "resume options must precede the session id");
  assert.equal(resumed.at(-1), "p");
  assert.ok(!resumed.includes("--ephemeral"), "a session implies persistence");
});

test("codex argv forwards a structured output schema", () => {
  const args = codexArgs("p", { readOnly: true, outputSchemaPath: "/tmp/result.schema.json" });
  assert.deepEqual(args.slice(args.indexOf("--output-schema"), args.indexOf("--output-schema") + 2), [
    "--output-schema", "/tmp/result.schema.json",
  ]);
});

test("structured Codex runs select the final agent message instead of commentary", () => {
  const event = (text: string) => ({
    timestamp: new Date().toISOString(), stream: "stdout" as const, text,
    parsed: { type: "item.completed", item: { type: "agent_message", text } },
  });
  assert.equal(finalCodexAgentMessage([event("Searching Gmail..."), event('{"matches":[]}')]), '{"matches":[]}');
});

test("claude structured and connector runs stream JSON with the schema and exact tool lists", () => {
  assert.deepEqual(
    claudeArgs("p", { readOnly: true, jsonSchema: '{"type":"object"}', allowedTools: ["mcp__g__search"], disallowedTools: ["mcp__g__send"] }),
    [
      "-p", "p", "--verbose", "--output-format", "stream-json", "--json-schema", '{"type":"object"}',
      "--permission-mode", "dontAsk",
      "--allowedTools", "Read,Grep,Glob,WebSearch,WebFetch,mcp__g__search",
      "--disallowedTools", "Bash,Edit,Write,NotebookEdit,mcp__g__send",
    ],
  );
  assert.deepEqual(
    claudeArgs("p", { streamJson: true, disallowedTools: ["mcp__g__send"] }),
    ["-p", "p", "--verbose", "--output-format", "stream-json", "--dangerously-skip-permissions", "--disallowedTools", "mcp__g__send"],
  );
});

test("every checked-in schema reaches claude without the $schema dialect marker it rejects", () => {
  const dir = path.resolve(import.meta.dirname, "../schemas");
  const files = fs.readdirSync(dir).filter((name) => name.endsWith(".schema.json"));
  assert.ok(files.length > 0);
  for (const name of files) {
    const original = JSON.parse(fs.readFileSync(path.join(dir, name), "utf8")) as Record<string, unknown>;
    const compact = JSON.parse(compactSchema(path.join(dir, name))) as Record<string, unknown>;
    assert.equal("$schema" in compact, false, `${name}: $schema must be stripped`);
    const { $schema: _dialect, ...rest } = original;
    assert.deepEqual(compact, rest, `${name}: every constraint survives`);
  }
});

test("finalClaudeResult prefers structured output and carries the CLI's own error flag", () => {
  const event = (parsed: Record<string, unknown>) => ({ timestamp: new Date().toISOString(), stream: "stdout" as const, text: "", parsed });
  assert.deepEqual(
    finalClaudeResult([event({ type: "system", subtype: "init" }), event({ type: "result", result: '{"a":1}', structured_output: { a: 1 }, is_error: false })]),
    { response: '{"a":1}', isError: false },
  );
  assert.deepEqual(
    finalClaudeResult([event({ type: "result", result: "Claude usage limit reached · resets 3pm", is_error: true })]),
    { response: "Claude usage limit reached · resets 3pm", isError: true },
  );
  assert.equal(finalClaudeResult([event({ text: "plain" })]), undefined);
});

test("every read-only claude argv is dontAsk with a read allowlist and denied write tools", () => {
  const shapes = everyArgv().filter((shape) => shape.provider === "claude" && shape.label.includes("readOnly=true"));
  assert.ok(shapes.length > 0);
  for (const { args, label } of shapes) {
    assert.ok(!args.includes("--dangerously-skip-permissions"), `${label}: read-only never bypasses permissions`);
    assert.equal(args[args.indexOf("--permission-mode") + 1], "dontAsk", label);
    assert.equal(args[args.indexOf("--allowedTools") + 1], "Read,Grep,Glob,WebSearch,WebFetch", label);
    assert.equal(args[args.indexOf("--disallowedTools") + 1], "Bash,Edit,Write,NotebookEdit", label);
    assert.ok(args.indexOf("hello") < args.indexOf("--permission-mode"), `${label}: the prompt precedes the variadic tool flags`);
  }
});

test("every writable claude argv carries --dangerously-skip-permissions and no tool disallow", () => {
  for (const { provider, args, label } of everyArgv()) {
    if (provider !== "claude" || label.includes("readOnly=true")) continue;
    assert.ok(args.includes("--dangerously-skip-permissions"), `${label}: claude keeps its permission flag`);
    assert.ok(!args.includes("--tools"), `${label}: claude is not tool-disabled`);
    assert.ok(!args.includes("--strict-mcp-config"), `${label}: claude keeps its MCP servers`);
    assert.ok(args.indexOf("hello") < args.indexOf("--dangerously-skip-permissions"), `${label}: the prompt precedes the trailing flag`);
  }
});

test("every codex argv preserves the correct sandbox, including the resume-only config form", () => {
  for (const { provider, args, label } of everyArgv()) {
    if (provider !== "codex") continue;
    const at = args.indexOf("--sandbox");
    const isResume = args[1] === "resume";
    if (isResume) {
      assert.equal(at, -1, `${label}: resume accepts sandbox only as config`);
      assert.ok(args.some((arg) => arg === 'sandbox_mode="read-only"' || arg === 'sandbox_mode="danger-full-access"'), `${label}: resume sandbox config missing`);
    } else {
      assert.ok(at >= 0, `${label}: --sandbox must be present`);
      assert.ok(["read-only", "danger-full-access"].includes(args[at + 1]), `${label}: unexpected sandbox ${args[at + 1]}`);
      assert.equal(args.filter((arg) => arg === "--sandbox").length, 1, `${label}: exactly one sandbox flag`);
    }
  }
});

// ---------------------------------------------------------------------------
// End-to-end through run().
// ---------------------------------------------------------------------------

/**
 * FAKE-SPAWN SEAM. `execute()` spawns the bare name `claude` / `codex`, resolved from PATH,
 * with `safeEnvironment` passing PATH through. A temp directory of stand-in executables placed
 * at the front of PATH intercepts the REAL spawn — the only way to prove the flags survive the
 * whole run() path (session choice, admission, fallback) and not merely the builder in
 * isolation. Each stand-in prints one JSONL event carrying its own argv.
 */
function fakeProviders(
  t: { after(fn: () => void): void },
  opts: { exit?: Partial<Record<ProviderName, number>>; provider?: ProviderName } = {},
): { runner: ProviderRunner; argvOf(result: { events: { parsed?: Record<string, unknown> }[] }): string[] } {
  const exit = opts.exit ?? {};
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), "henry-fakebin-"));
  for (const name of ["claude", "codex"] as ProviderName[]) {
    fs.writeFileSync(
      path.join(dir, name),
      `#!/usr/bin/env node\n`
      + `process.stdout.write(JSON.stringify({ text: "OK ${name}", argv: process.argv.slice(2) }) + "\\n");\n`
      + `process.exit(${exit[name] ?? 0});\n`,
      { mode: 0o755 },
    );
  }
  const previousPath = process.env.PATH;
  process.env.PATH = `${dir}${path.delimiter}${previousPath ?? ""}`;
  t.after(() => { process.env.PATH = previousPath; fs.rmSync(dir, { recursive: true, force: true }); });

  const root = fs.mkdtempSync(path.join(os.tmpdir(), "henry-fakerun-"));
  t.after(() => fs.rmSync(root, { recursive: true, force: true }));
  const dataDir = path.join(root, "data");
  fs.mkdirSync(dataDir, { recursive: true });
  const config = {
    ...loadConfig(root), rootDir: root, dataDir,
    activityPath: path.join(dataDir, "activity.jsonl"),
    settingsPath: path.join(dataDir, "settings.json"),
    ...(opts.provider ? { provider: opts.provider } : {}),
  };
  const admission = new AdmissionController({ samplePressure: async () => "ok" as const });
  return {
    runner: new ProviderRunner(config, new ActivityLog(config.activityPath), admission),
    argvOf: (result) => {
      const event = result.events.find((e) => Array.isArray(e.parsed?.argv));
      assert.ok(event, "the stand-in provider should have reported its argv");
      return event.parsed!.argv as string[];
    },
  };
}

test("a real spawned claude run is BYTE-IDENTICAL to Henry's long-standing argv", async (t) => {
  const { runner, argvOf } = fakeProviders(t);
  const result = await runner.run("hi", { provider: "claude", role: "repl", timeoutMs: 20_000 });
  assert.equal(result.exitCode, 0);
  // Plus the Gmail delivery deny list every non-send Claude run carries (empty cache → fallback).
  assert.deepEqual(argvOf(result), ["-p", "hi", "--dangerously-skip-permissions", "--disallowedTools", CLAUDE_GMAIL_SEND_FALLBACK.join(",")]);
});

test("a real spawned codex run keeps danger-full-access when not readOnly", async (t) => {
  const { runner, argvOf } = fakeProviders(t);
  // No role at all — the unlabelled path, which many callers use.
  const result = await runner.run("hi", { provider: "codex", timeoutMs: 20_000 });
  assert.equal(result.exitCode, 0);
  assert.deepEqual(argvOf(result), [
    "exec", "-m", "gpt-5.6-sol", "--json", "--ephemeral", "--sandbox", "danger-full-access",
    "-c", 'approval_policy="never"', "-c", 'model_reasoning_effort="low"', "--skip-git-repo-check", "hi",
  ]);
});

test("a read-only fallback lands on claude with claude's read-only argv", async (t) => {
  // config.provider=codex, unpinned so fallback is allowed; codex exits 3 and claude takes the
  // turn without ever gaining write access.
  const { runner, argvOf } = fakeProviders(t, { exit: { codex: 3 }, provider: "codex" });
  const result = await runner.run("hi", { role: "standup-scan", readOnly: true, timeoutMs: 20_000 });
  assert.equal(result.provider, "claude", "codex exited 3, so claude should have taken the turn");
  assert.deepEqual(argvOf(result), [
    "-p", "hi", "--permission-mode", "dontAsk",
    "--allowedTools", "Read,Grep,Glob,WebSearch,WebFetch", "--disallowedTools", ["Bash,Edit,Write,NotebookEdit", ...CLAUDE_GMAIL_SEND_FALLBACK].join(","),
  ]);
});

test("a writable run that failed after producing output is not re-run on the other CLI", async (t) => {
  // The stand-in codex printed an event before exiting 3: it may already have edited files, so
  // re-running the prompt on claude could apply the work twice.
  const { runner } = fakeProviders(t, { exit: { codex: 3 }, provider: "codex" });
  const result = await runner.run("hi", { role: "standup-scan", timeoutMs: 20_000 });
  assert.equal(result.provider, "codex");
  assert.equal(result.exitCode, 3);
});

test("a readOnly run is pinned to the configured provider and never falls back", async (t) => {
  // readOnly's promise: pin to ONE provider, no cross-provider fallback — vision's explicit
  // claude choice must not land on a provider that cannot see the image.
  const { runner } = fakeProviders(t, { exit: { claude: 4 } });
  const result = await runner.run("hi", { provider: "claude", readOnly: true, role: "vision", timeoutMs: 20_000 });
  assert.equal(result.provider, "claude");
  assert.equal(result.exitCode, 4, "claude failed and no codex attempt should have followed");
});
