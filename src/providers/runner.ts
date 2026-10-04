import { spawn } from "node:child_process";
import { randomUUID } from "node:crypto";
import { readFileSync } from "node:fs";
import type { HenryConfig } from "../config.ts";
import type { ActivityLog } from "../activity.ts";
import type { ActivityKind, DispatchTier, ProviderEvent, ProviderName, RunResult } from "../types.ts";
import { safeEnvironment } from "../util/env.ts";
import { isPublicTurn, isVoiceTurn, PUBLIC_TURN_ENV, VOICE_TURN_ENV } from "../guardrails.ts";
import { publicClaudeArgs, publicCodexArgs, publicEnvironment, publicTurnViolation } from "./public-sandbox.ts";
import { homedir } from "node:os";
import path from "node:path";
import { SessionManager, sessionArgs } from "./session.ts";
import { AdmissionController, sharedAdmissionController } from "../orchestration/admission.ts";
import { notifyReminder, type ReminderNotifier } from "../reminders/service.ts";
import { readSettings } from "../util/settings.ts";
import {
  CAPABILITY_FILE,
  claudeGmailDeniedTools,
  codexVoiceTurnOverrides,
  describeClaudeGmail,
  ensureClaudeGmailMcpConfig,
  gmailAccessFor,
  gmailToolAccess,
  readCapabilities,
  recordClaudeInit,
  type ConnectorName,
} from "./capabilities.ts";
import {
  LIMIT_LEDGER_FILE,
  ProviderLimitLedger,
  configureProviderLimits,
  describeLimited,
  detectMissingBinary,
  detectRunLimit,
  type LimitDetection,
  type LimitState,
} from "./limits.ts";

export interface RunOptions {
  /**
   * Names a long-lived conversation surface (e.g. "repl", "dashboard-ask").
   * When set, the run resumes that surface's provider session instead of a
   * cold ephemeral spawn (latency §11.5 #2). Callers that set this SHOULD
   * send slim prompts on resumed turns — ask `acquireSession` first.
   */
  surface?: string;
  /** Precomputed session from acquireSession() — lets the caller build a slim prompt for resumed turns. */
  session?: { id: string; fresh: boolean; provider: ProviderName };
  provider?: ProviderName;
  /**
   * How firmly `provider` binds. Absent: a billing pin that roams only with
   * providers.fallbackPinned. "soft": a preference that hands off to the other CLI whenever
   * fallback is on. "hard": never roams (approved outbound sends).
   */
  pin?: "hard" | "soft";
  /** A connector the run cannot work without; a CLI that cannot prove it is skipped. */
  connector?: ConnectorName;
  cwd?: string;
  role?: string;
  readOnly?: boolean;
  /** MASTER_PLAN §11.1 tier; absent keeps the configured default models. */
  tier?: DispatchTier;
  /** Time spent assembling prompt/memory/RAG before this provider is admitted. */
  promptBuildMs?: number;
  /** Wall-clock envelope per provider attempt (§7). */
  timeoutMs?: number;
  /** Codex structured-output schema. Unsupported providers ignore this option. */
  outputSchemaPath?: string;
  /**
   * Claude only: an MCP config file to load EXCLUSIVELY (`--mcp-config <path> --strict-mcp-config`).
   * A `connector: "gmail"` run defaults to the Henry-owned Gmail MCP config
   * (capabilities.ts ensureClaudeGmailMcpConfig), so it sees exactly that Gmail server. Codex ignores it.
   */
  mcpConfigPath?: string;
  /**
   * Claude only: a background run that needs neither MCP servers nor the operator's user-level
   * settings/skills starts lean (`--strict-mcp-config --setting-sources project,local`). Ignored
   * on a connector run unless `mcpConfigPath` supplies the connector. Codex ignores it.
   */
  lean?: boolean;
  /**
   * The run serves a voice-originated turn. The child (and everything it spawns) gets
   * HENRY_VOICE_TURN=1, which makes every approve/claim/execute/send path refuse in code
   * (src/guardrails.ts), and the provider's mail connector loses its sending tools. A process
   * that already carries HENRY_VOICE_TURN=1 treats every run as a voice turn, so the flag
   * survives grandchild `henry …` commands.
   */
  voiceTurn?: boolean;
  /**
   * A PUBLIC VISITOR TURN (src/public/turn.ts). The run is spawned with the public sandbox argv
   * (src/providers/public-sandbox.ts: no tools, no MCP, no settings, no session), a minimal
   * environment carrying HENRY_PUBLIC_TURN=1, in `cwd` (required: an empty scratch directory),
   * and any answer whose events show a tool call is discarded. `surface`, `session`,
   * `connector`, `outputSchemaPath` and `voiceTurn` are ignored. `systemPrompt` carries the public
   * rules: Claude receives it via --system-prompt; Codex receives it prepended to the prompt.
   */
  publicTurn?: {
    systemPrompt: string;
    /** A model per provider for this public turn (HENRY_PUBLIC_MODEL); absent keeps the tier's model. */
    models?: Partial<Record<ProviderName, string>>;
  };
  onEvent?: (event: ProviderEvent) => void;
}

export const PUBLIC_TURN_NESTED_REFUSAL = "A public visitor turn cannot start another provider run.";

/** Default wall-clock envelope: 5 minutes (MASTER_PLAN §7). */
export const DEFAULT_ENVELOPE_MS = 300_000;
/** Grace period between SIGTERM and SIGKILL. */
export const ENVELOPE_KILL_GRACE_MS = 10_000;
/** Fast delegated worker for t0 triage work. Config may override it per deployment. */
export const CODEX_T0_MODEL = "gpt-5.5";
export const ENVELOPE_TIMEOUT_ERROR = "envelope timeout";
/** Waiting longer than this in the admission queue is worth recording. */
export const QUEUE_NOTICE_MS = 5_000;
export const CODEX_RESUME_TAILOR_MODEL = "gpt-5.5";
export const CODEX_APPLICATION_REVIEW_MODEL = "gpt-5.5";
export const CODEX_APPLICATION_MANAGER_MODEL = "gpt-5.6-sol";
const CODEX_JOB_ROLE_MODELS = {
  "resume-tailor": { key: "codexResumeTailorModel", fallback: CODEX_RESUME_TAILOR_MODEL },
  "application-review": { key: "codexApplicationReviewModel", fallback: CODEX_APPLICATION_REVIEW_MODEL },
  "application-manager": { key: "codexApplicationManagerModel", fallback: CODEX_APPLICATION_MANAGER_MODEL },
} as const;
type CodexJobRole = keyof typeof CODEX_JOB_ROLE_MODELS;

function now(): string { return new Date().toISOString(); }

function parseJsonLine(line: string): Record<string, unknown> | undefined {
  try {
    const value = JSON.parse(line) as unknown;
    return value && typeof value === "object" ? value as Record<string, unknown> : undefined;
  } catch { return undefined; }
}

function collectText(value: unknown, output: string[]): void {
  if (!value || typeof value !== "object") return;
  const record = value as Record<string, unknown>;
  if (typeof record.text === "string") output.push(record.text);
  for (const child of Object.values(record)) {
    if (child && typeof child === "object") collectText(child, output);
  }
}

/** Codex JSONL can contain several commentary messages before its final schema-bound answer. */
export function finalCodexAgentMessage(events: ProviderEvent[]): string | undefined {
  for (let index = events.length - 1; index >= 0; index -= 1) {
    const parsed = events[index]?.parsed as Record<string, unknown> | undefined;
    if (parsed?.type !== "item.completed") continue;
    const item = parsed.item as Record<string, unknown> | undefined;
    if (item?.type === "agent_message" && typeof item.text === "string" && item.text.trim()) return item.text.trim();
  }
  return undefined;
}

/**
 * Codex argv for one dispatch. Exported as the testable seam for tier flags.
 * t0 pins a cheap model, t1 (and no tier) keeps the configured/default model,
 * t1 keeps the Sol coordinator at low reasoning for token-efficient everyday
 * orchestration; t2 raises reasoning effort for genuinely complex work.
 *
 * The sandbox follows `readOnly` and nothing else: Henry is agentic by design —
 * its brain (repl, telegram, dashboard chat, jobs, standup, the scheduler)
 * legitimately runs CLI commands and edits files on the owner's machine, and that
 * IS the product.
 */
export function codexArgs(
  prompt: string,
  options: {
    readOnly?: boolean; tier?: DispatchTier; model?: string; t0Model?: string; session?: { id: string; fresh: boolean }; outputSchemaPath?: string;
    /** Extra `-c key=value` pairs (already flag-paired), e.g. codexVoiceTurnOverrides(). */
    extraConfig?: string[];
  } = { readOnly: false },
): string[] {
  // `model` is the normal/t1/t2 model. Keep the t0 worker separate so a
  // caller's heavyweight configured model can never accidentally reach a
  // cheap dispatch, while deployments may still choose their own t0 worker.
  const model = options.tier === "t0" ? (options.t0Model || CODEX_T0_MODEL) : options.model;
  const isResume = options.session !== undefined && !options.session.fresh;
  const effort = options.tier === "t2" ? "high" : "low";
  const config = [
    "-c", 'approval_policy="never"',
    // `codex exec resume` does not accept `--sandbox`; its equivalent must be a
    // config override. Keeping this explicit also prevents the global xhigh
    // operator preference from leaking into Henry's interactive latency path.
    ...(isResume ? ["-c", `sandbox_mode="${options.readOnly ? "read-only" : "danger-full-access"}"`] : []),
    "-c", `model_reasoning_effort="${effort}"`,
    ...(options.extraConfig ?? []),
  ];
  // Sessions imply persistence: drop --ephemeral whenever a surface session is in play.
  // Important CLI detail: `resume` options precede SESSION_ID; arguments after it
  // are interpreted as the prompt. The older order made every resumed Codex turn
  // fail on `--sandbox` before the model could respond.
  if (isResume) {
    return [
      "exec", "resume",
      ...(model ? ["-m", model] : []),
      "--json", ...config, "--skip-git-repo-check",
      options.session!.id, prompt,
    ];
  }
  return [
    "exec",
    ...(model ? ["-m", model] : []),
    "--json", ...(options.session ? [] : ["--ephemeral"]),
    ...(options.outputSchemaPath ? ["--output-schema", options.outputSchemaPath] : []),
    "--sandbox", options.readOnly ? "read-only" : "danger-full-access",
    ...config,
    "--skip-git-repo-check", prompt,
  ];
}

/**
 * Claude tier defaults, used when a deployment names no model of its own. t1 is explicit so a
 * Henry run never inherits whatever model the operator picked for their own interactive Claude
 * (~/.claude/settings.json) — the Claude counterpart of pinning Sol on the Codex seat.
 */
export const CLAUDE_T0_MODEL = "haiku";
export const CLAUDE_T1_MODEL = "sonnet";
export const CLAUDE_T2_MODEL = "opus";

/** The installed CLI's `--effort` levels (claude --help, v2.1.258). */
export const CLAUDE_EFFORT_LEVELS = ["low", "medium", "high", "xhigh", "max"] as const;
export type ClaudeEffort = typeof CLAUDE_EFFORT_LEVELS[number];
export type ClaudeEfforts = Partial<Record<DispatchTier, ClaudeEffort>>;
/**
 * Per-tier reasoning effort, mirroring Codex's forced `model_reasoning_effort` (t0/t1 low, t2
 * high). Claude t1 is `medium`: measured live 2026-10-04 on sonnet, medium was no slower than low
 * (first text 4.6s/4.6s vs 5.6s/4.3s, total 6.7s/5.9s vs 8.7s/6.7s) and low visibly second-guessed
 * itself mid-answer. Absent tier = t1, exactly as on the Codex seat.
 */
export const CLAUDE_DEFAULT_EFFORTS: Record<DispatchTier, ClaudeEffort> = { t0: "low", t1: "medium", t2: "high" };

/** Claude's per-role models for the job pipeline, mirroring CODEX_JOB_ROLE_MODELS. */
export const CLAUDE_RESUME_TAILOR_MODEL = "sonnet";
export const CLAUDE_APPLICATION_REVIEW_MODEL = "sonnet";
export const CLAUDE_APPLICATION_MANAGER_MODEL = "sonnet";
const CLAUDE_JOB_ROLE_MODELS = {
  "resume-tailor": { key: "claudeResumeTailorModel", fallback: CLAUDE_RESUME_TAILOR_MODEL },
  "application-review": { key: "claudeApplicationReviewModel", fallback: CLAUDE_APPLICATION_REVIEW_MODEL },
  "application-manager": { key: "claudeApplicationManagerModel", fallback: CLAUDE_APPLICATION_MANAGER_MODEL },
} as const;

/** Claude knobs that live outside HenryConfig: tier efforts and job-role models (HENRY_CLAUDE_*). */
export interface ClaudeTuning {
  efforts: ClaudeEfforts;
  claudeResumeTailorModel?: string;
  claudeApplicationReviewModel?: string;
  claudeApplicationManagerModel?: string;
}

function effortValue(value: string | undefined): ClaudeEffort | undefined {
  const normalized = value?.trim().toLowerCase();
  return (CLAUDE_EFFORT_LEVELS as readonly string[]).includes(normalized ?? "") ? normalized as ClaudeEffort : undefined;
}

/**
 * Reads the Claude tuning env: HENRY_CLAUDE_EFFORT (t1/default), HENRY_CLAUDE_T0_EFFORT,
 * HENRY_CLAUDE_T2_EFFORT, and HENRY_CLAUDE_{RESUME_TAILOR,APPLICATION_REVIEW,APPLICATION_MANAGER}_MODEL.
 * An unknown effort value is ignored (the tier default stands) rather than handed to the CLI,
 * which would reject the whole run.
 */
export function claudeTuningFromEnv(env: NodeJS.ProcessEnv = process.env): ClaudeTuning {
  const read = (name: string): string | undefined => (env[`HENRY_${name}`] ?? env[`LAVU_${name}`])?.trim() || undefined;
  const efforts: ClaudeEfforts = {};
  const t0 = effortValue(read("CLAUDE_T0_EFFORT"));
  const t1 = effortValue(read("CLAUDE_EFFORT"));
  const t2 = effortValue(read("CLAUDE_T2_EFFORT"));
  if (t0) efforts.t0 = t0;
  if (t1) efforts.t1 = t1;
  if (t2) efforts.t2 = t2;
  return {
    efforts,
    claudeResumeTailorModel: read("CLAUDE_RESUME_TAILOR_MODEL"),
    claudeApplicationReviewModel: read("CLAUDE_APPLICATION_REVIEW_MODEL"),
    claudeApplicationManagerModel: read("CLAUDE_APPLICATION_MANAGER_MODEL"),
  };
}

/** Built-in tools a read-only Claude run may use: look, search, fetch — never mutate. */
export const CLAUDE_READ_ONLY_TOOLS = ["Read", "Grep", "Glob", "WebSearch", "WebFetch"];
/** Denied outright on read-only runs, on top of dontAsk's allowlist. */
export const CLAUDE_WRITE_TOOLS = ["Edit", "Write", "NotebookEdit"];

/** Henry's own CLI subcommands that only read (status, recall, listings). Never approve/send/remember. */
const HENRY_READ_COMMANDS = [
  "status", "memory search", "remind list", "approve list", "schedule list", "schedule status",
  "knowledge search", "knowledge stats", "mailwatch status", "workflow list",
];
/**
 * The narrow read-only shell a read-only Claude run gets — parity with Codex's read-only sandbox,
 * which still lets the model run shell reads. Claude permission-rule syntax (`Bash(prefix:*)` is a
 * prefix match), verified live against CLI v2.1.258 under `dontAsk` on 2026-10-04:
 *   allowed: `git status --short`, `git log --oneline -1`, `git diff --stat`, `ls`, `ls -la`;
 *   denied:  `touch x`, `ls > out.txt`, `ls; touch b`, `ls && touch c`, `ls $(touch e)` — the CLI
 *            checks every subcommand and redirection, so a read prefix cannot smuggle a write.
 * Nothing here writes, sends, or talks to the network.
 */
export const CLAUDE_READ_ONLY_BASH = [
  "Bash(git status:*)", "Bash(git log:*)", "Bash(git diff:*)", "Bash(git show:*)",
  "Bash(git rev-parse:*)", "Bash(git blame:*)", "Bash(git branch --show-current)", "Bash(git remote -v)",
  "Bash(ls)", "Bash(ls:*)", "Bash(pwd)",
  ...HENRY_READ_COMMANDS.flatMap((command) => [
    `Bash(npx tsx src/cli.ts ${command}:*)`, `Bash(henry ${command}:*)`, `Bash(node bin/henry.mjs ${command}:*)`,
  ]),
];
/**
 * The one write hole in the read prefixes above: `git log/diff/show --output=<file>` writes a
 * file, and the live probe confirmed `Bash(git log:*)` alone allows it. Deny wins over allow.
 */
export const CLAUDE_READ_ONLY_BASH_DENY = [
  "Bash(git log *--output*)", "Bash(git diff *--output*)", "Bash(git show *--output*)",
];

/**
 * Claude argv for one dispatch (subscription CLI — never the API).
 * t0 → the t0 worker, t2 → the deep specialist, t1/absent → the configured model or sonnet.
 * Every dispatch carries `--effort` for its tier (CLAUDE_DEFAULT_EFFORTS, overridable), the
 * counterpart of Codex's forced model_reasoning_effort.
 *
 * The tier models are parameters rather than literals for the same reason the Codex
 * side takes them: which model serves a tier is a DEPLOYMENT decision, so moving the
 * brain to the Claude seat stays a config change and never a code change.
 *
 * A writable run is the prompt followed by `--dangerously-skip-permissions`, which is
 * how the agent edits files on the owner's machine. A read-only run is Claude's equivalent of
 * Codex's read-only sandbox: `dontAsk` denies every tool not on the read allowlist (which holds
 * a narrow read-only shell, CLAUDE_READ_ONLY_BASH), and the write tools are denied by name as
 * well (verified live 2026-09-13: a write request is refused).
 * An `exactTools` run (the approved Gmail send) is `dontAsk` with only its own allowlist: none of
 * the read tools, no shell, no web, writes and Bash denied by name.
 * Tool lists are comma-joined single arguments placed after the prompt, because the CLI's
 * variadic tool flags would otherwise swallow the prompt as a tool name.
 *
 * `lean` trims startup for background runs that need neither MCP servers nor the operator's
 * user-level settings/skills: `--strict-mcp-config` (no MCP servers; measured live: first text
 * 5.4s → 3.3s, the MCP handshakes) and `--setting-sources project,local`. `mcpConfigPath` loads
 * exactly that MCP config, strictly — the hook a connector run uses to bring its own server.
 */
export function claudeArgs(
  prompt: string,
  options: {
    readOnly?: boolean; tier?: DispatchTier; model?: string; t0Model?: string; t2Model?: string;
    session?: { id: string; fresh: boolean };
    /** Per-tier effort overrides; unset tiers use CLAUDE_DEFAULT_EFFORTS. */
    efforts?: ClaudeEfforts;
    /** Compact JSON Schema text — the Claude counterpart of Codex's --output-schema. */
    jsonSchema?: string;
    /** Stream JSON even without a schema (events for streaming, tool-start, init proof). */
    streamJson?: boolean;
    /** Also stream text deltas (interactive surfaces). Only meaningful with stream-json. */
    includePartialMessages?: boolean;
    allowedTools?: string[];
    disallowedTools?: string[];
    /**
     * `dontAsk` with EXACTLY `allowedTools` — no read toolset, no read-only shell, no web, no
     * edits (the approved Gmail send). Takes precedence over `readOnly`.
     */
    exactTools?: boolean;
    /** Skip MCP servers and user-level settings for a background run. */
    lean?: boolean;
    /** Load exactly this MCP config (`--mcp-config <path> --strict-mcp-config`). */
    mcpConfigPath?: string;
  } = {},
): string[] {
  const model = options.tier === "t0"
    ? (options.t0Model || CLAUDE_T0_MODEL)
    : options.tier === "t2"
      ? (options.t2Model || CLAUDE_T2_MODEL)
      : (options.model || CLAUDE_T1_MODEL);
  const tier: DispatchTier = options.tier ?? "t1";
  const effort = options.efforts?.[tier] ?? CLAUDE_DEFAULT_EFFORTS[tier];
  const session = options.session ? sessionArgs("claude", options.session).claudeArgs : [];
  const head = ["-p", "--model", model, "--effort", effort, ...session, prompt];
  const json = Boolean(options.jsonSchema || options.streamJson);
  const streamed = json
    ? [
      "--verbose", "--output-format", "stream-json",
      ...(options.includePartialMessages ? ["--include-partial-messages"] : []),
      ...(options.jsonSchema ? ["--json-schema", options.jsonSchema] : []),
    ]
    : [];
  // --mcp-config is variadic: --strict-mcp-config right after it ends the list.
  const mcp = options.mcpConfigPath
    ? ["--mcp-config", options.mcpConfigPath, "--strict-mcp-config"]
    : options.lean ? ["--strict-mcp-config"] : [];
  const lean = options.lean ? ["--setting-sources", "project,local"] : [];
  const tail = [...streamed, ...mcp, ...lean];
  const denied = options.disallowedTools ?? [];
  if (options.exactTools) {
    const allowed = options.allowedTools ?? [];
    return [
      ...head, ...tail,
      "--permission-mode", "dontAsk",
      ...(allowed.length ? ["--allowedTools", allowed.join(",")] : []),
      "--disallowedTools", [...new Set([...CLAUDE_WRITE_TOOLS, "Bash", ...denied])].join(","),
    ];
  }
  if (options.readOnly) {
    return [
      ...head, ...tail,
      "--permission-mode", "dontAsk",
      "--allowedTools", [...CLAUDE_READ_ONLY_TOOLS, ...CLAUDE_READ_ONLY_BASH, ...(options.allowedTools ?? [])].join(","),
      "--disallowedTools", [...CLAUDE_WRITE_TOOLS, ...CLAUDE_READ_ONLY_BASH_DENY, ...denied].join(","),
    ];
  }
  return [...head, ...tail, "--dangerously-skip-permissions", ...(denied.length ? ["--disallowedTools", denied.join(",")] : [])];
}

export function buildProviderArgs(
  provider: ProviderName,
  prompt: string,
  options: {
    readOnly: boolean; tier?: DispatchTier; role?: string;
    codexModel?: string; codexT0Model?: string; codexT2Model?: string;
    codexResumeTailorModel?: string; codexApplicationReviewModel?: string; codexApplicationManagerModel?: string;
    claudeModel?: string; claudeT0Model?: string; claudeT2Model?: string; session?: { id: string; fresh: boolean };
    claudeResumeTailorModel?: string; claudeApplicationReviewModel?: string; claudeApplicationManagerModel?: string;
    claudeEfforts?: ClaudeEfforts;
    outputSchemaPath?: string;
    claudeJsonSchema?: string; claudeStreamJson?: boolean; claudeIncludePartialMessages?: boolean;
    claudeAllowedTools?: string[]; claudeDisallowedTools?: string[]; claudeExactTools?: boolean;
    claudeLean?: boolean; claudeMcpConfigPath?: string;
    codexExtraConfig?: string[];
  },
): string[] {
  const route = resolveProviderRoute(provider, options);
  return provider === "codex"
    ? codexArgs(prompt, { readOnly: options.readOnly, tier: route.tier, model: route.model, t0Model: options.codexT0Model, session: options.session, outputSchemaPath: options.outputSchemaPath, extraConfig: options.codexExtraConfig })
    : claudeArgs(prompt, {
      readOnly: options.readOnly, tier: route.tier, model: route.model,
      t0Model: options.claudeT0Model, t2Model: options.claudeT2Model, session: options.session,
      efforts: options.claudeEfforts,
      jsonSchema: options.claudeJsonSchema, streamJson: options.claudeStreamJson,
      includePartialMessages: options.claudeIncludePartialMessages,
      allowedTools: options.claudeAllowedTools, disallowedTools: options.claudeDisallowedTools,
      exactTools: options.claudeExactTools,
      lean: options.claudeLean, mcpConfigPath: options.claudeMcpConfigPath,
    });
}

/**
 * A checked-in schema file as one compact argv string for Claude's --json-schema. The top-level
 * `$schema` dialect marker is dropped: Claude's validator rejects the draft 2020-12 URI Codex's
 * schemas carry (found by the live failover check, 2026-09-13), and the marker adds no constraint.
 */
export function compactSchema(schemaPath: string): string {
  const { $schema: _dialect, ...schema } = JSON.parse(readFileSync(schemaPath, "utf8")) as Record<string, unknown>;
  return JSON.stringify(schema);
}

/**
 * Claude's stream-json run ends in one `result` event carrying the structured output (schema
 * runs) or the final text, plus whether the CLI itself reported an error (a usage-limit notice
 * arrives this way).
 */
export function finalClaudeResult(events: ProviderEvent[]): { response: string; isError: boolean } | undefined {
  for (let index = events.length - 1; index >= 0; index -= 1) {
    const parsed = events[index]?.parsed;
    if (parsed?.type !== "result") continue;
    const structured = parsed.structured_output;
    const response = structured !== undefined && structured !== null
      ? JSON.stringify(structured)
      : typeof parsed.result === "string" ? parsed.result.trim() : "";
    return { response, isError: parsed.is_error === true };
  }
  return undefined;
}

/**
 * The text of Claude's whole `assistant` messages, in order — the partial-result fallback when a
 * stream-json run never reached its `result` event (envelope timeout, crash). Deliberately ignores
 * `stream_event` text deltas: with --include-partial-messages every delta is repeated by the
 * whole message, and collecting both would double the answer.
 */
export function claudeAssistantText(events: ProviderEvent[]): string {
  const parts: string[] = [];
  for (const event of events) {
    const parsed = event.parsed;
    if (parsed?.type !== "assistant") continue;
    const content = (parsed.message as Record<string, unknown> | undefined)?.content;
    if (!Array.isArray(content)) continue;
    for (const block of content) {
      const record = block as Record<string, unknown> | null;
      if (record?.type === "text" && typeof record.text === "string" && record.text.trim()) parts.push(record.text.trim());
    }
  }
  return parts.join("\n\n");
}

export interface ProviderRoute {
  tier?: DispatchTier;
  model?: string;
  roleModelOverride: boolean;
}

export function resolveProviderRoute(
  provider: ProviderName,
  options: {
    tier?: DispatchTier; role?: string;
    codexModel?: string; codexT0Model?: string; codexT2Model?: string;
    codexResumeTailorModel?: string; codexApplicationReviewModel?: string; codexApplicationManagerModel?: string;
    claudeModel?: string; claudeT0Model?: string; claudeT2Model?: string;
    claudeResumeTailorModel?: string; claudeApplicationReviewModel?: string; claudeApplicationManagerModel?: string;
  },
): ProviderRoute {
  if (provider === "codex" && isJobRole(options.role)) {
    const routing = CODEX_JOB_ROLE_MODELS[options.role];
    return { tier: "t1", model: options[routing.key] || routing.fallback, roleModelOverride: true };
  }
  if (provider === "claude" && isJobRole(options.role)) {
    // Same contract as the Codex job roles: the role picks the model and pins t1.
    const routing = CLAUDE_JOB_ROLE_MODELS[options.role];
    return { tier: "t1", model: options[routing.key] || routing.fallback, roleModelOverride: true };
  }
  if (provider === "claude") {
    const model = options.tier === "t0"
      ? options.claudeT0Model || CLAUDE_T0_MODEL
      : options.tier === "t2"
        ? options.claudeT2Model || CLAUDE_T2_MODEL
        : options.claudeModel || CLAUDE_T1_MODEL;
    return { tier: options.tier, model, roleModelOverride: false };
  }
  const model = options.tier === "t0"
    ? options.codexT0Model || CODEX_T0_MODEL
    : options.tier === "t2"
      ? options.codexT2Model || options.codexModel
      : options.codexModel;
  return { tier: options.tier, model, roleModelOverride: false };
}

/** The job-pipeline roles both seats route to role models (CODEX_/CLAUDE_JOB_ROLE_MODELS share keys). */
function isJobRole(role: string | undefined): role is CodexJobRole {
  return role === "resume-tailor" || role === "application-review" || role === "application-manager";
}

/**
 * Spawns a provider under a wall-clock envelope. On timeout the child gets
 * SIGTERM, then SIGKILL after a grace period, and the run resolves with
 * whatever partial output was captured (partial-results-on-failure, §7).
 * Exported for tests; production callers go through ProviderRunner.run.
 */
export async function execute(
  command: string,
  args: string[],
  cwd: string,
  provider: ProviderName,
  options: RunOptions = {},
): Promise<RunResult> {
  const runId = randomUUID();
  const started = Date.now();
  const events: ProviderEvent[] = [];
  const stdoutText: string[] = [];
  const stderrText: string[] = [];
  // Phase timings (latency §11.5 round 2): let slowness be diagnosed from the
  // activity log/dashboard without new UI. Both stay null if the run never
  // produced the corresponding event before completion/timeout.
  let firstEventMs: number | null = null;
  let firstTextMs: number | null = null;
  const child = spawn(command, args, {
    cwd,
    // A public turn gets the minimal public environment (no tokens, HENRY_PUBLIC_TURN=1).
    env: options.publicTurn ? publicEnvironment(provider, { HENRY_RUN_ID: runId }) : safeEnvironment(provider, {
      CI: "1", HENRY_RUN_ID: runId,
      // The voice rail: set for a voice turn, and re-propagated from a process that already
      // carries it (safeEnvironment's allowlist would otherwise drop it at the next hop).
      ...(options.voiceTurn || isVoiceTurn() ? { [VOICE_TURN_ENV]: "1" } : {}),
      ...(isPublicTurn() ? { [PUBLIC_TURN_ENV]: "1" } : {}),
    }),
    stdio: ["ignore", "pipe", "pipe"],
  });

  const emit = (stream: ProviderEvent["stream"], text: string): void => {
    const parsed = stream === "stdout" ? parseJsonLine(text) : undefined;
    const event: ProviderEvent = { timestamp: now(), stream, text, ...(parsed ? { parsed } : {}) };
    events.push(event);
    if (stream === "stdout") {
      if (firstEventMs === null) firstEventMs = Date.now() - started;
      if (firstTextMs === null && parsed) {
        const extracted: string[] = [];
        collectText(parsed, extracted);
        if (extracted.some((piece) => piece.trim())) firstTextMs = Date.now() - started;
      }
    }
    options.onEvent?.(event);
  };

  child.stdout.setEncoding("utf8");
  child.stderr.setEncoding("utf8");
  // Per-stream partial-line carry (audit 2026-08-09 H2): a JSONL event bigger than
  // one pipe chunk (~64KB, routine for long replies) used to be split mid-line,
  // fail parsing on both halves, and vanish from `response` entirely because other
  // small events still parsed. The remainder buffers stitch lines across chunks;
  // whatever is left unterminated at close is flushed as a final line.
  let stdoutRemainder = "";
  let stderrRemainder = "";
  child.stdout.on("data", (chunk: string) => {
    stdoutText.push(chunk);
    const lines = (stdoutRemainder + chunk).split(/\r?\n/);
    stdoutRemainder = lines.pop() ?? "";
    for (const line of lines) if (line) emit("stdout", line);
  });
  child.stderr.on("data", (chunk: string) => {
    stderrText.push(chunk);
    const lines = (stderrRemainder + chunk).split(/\r?\n/);
    stderrRemainder = lines.pop() ?? "";
    for (const line of lines) if (line) emit("stderr", line);
  });
  const flushRemainders = (): void => {
    if (stdoutRemainder.trim()) emit("stdout", stdoutRemainder);
    if (stderrRemainder.trim()) emit("stderr", stderrRemainder);
    stdoutRemainder = "";
    stderrRemainder = "";
  };

  const envelopeMs = options.timeoutMs ?? DEFAULT_ENVELOPE_MS;
  let timedOut = false;
  let killTimer: NodeJS.Timeout | undefined;
  const envelopeTimer = envelopeMs > 0 && Number.isFinite(envelopeMs)
    ? setTimeout(() => {
        timedOut = true;
        emit("system", `${ENVELOPE_TIMEOUT_ERROR} after ${envelopeMs}ms; sending SIGTERM`);
        child.kill("SIGTERM");
        killTimer = setTimeout(() => child.kill("SIGKILL"), ENVELOPE_KILL_GRACE_MS);
        killTimer.unref?.();
      }, envelopeMs)
    : undefined;
  envelopeTimer?.unref?.();

  const clearTimers = (): void => {
    if (envelopeTimer) clearTimeout(envelopeTimer);
    if (killTimer) clearTimeout(killTimer);
  };

  return await new Promise<RunResult>((resolve) => {
    child.once("error", (error) => {
      clearTimers();
      resolve({
        runId, provider, response: "", exitCode: null, durationMs: Date.now() - started,
        error: error.message, events, firstEventMs, firstTextMs,
      });
    });
    child.once("close", (exitCode) => {
      clearTimers();
      flushRemainders();
      const extracted: string[] = [];
      for (const event of events) if (event.parsed) collectText(event.parsed, extracted);
      const raw = stdoutText.join("").trim();
      const combined = [...new Set(extracted.map((text) => text.trim()).filter(Boolean))].join("\n\n");
      const claudeResult = provider === "claude" ? finalClaudeResult(events) : undefined;
      const response = (provider === "codex" && options.outputSchemaPath ? finalCodexAgentMessage(events) : undefined)
        ?? (claudeResult?.response || undefined)
        ?? ((provider === "claude" ? claudeAssistantText(events) : "") || undefined)
        ?? (combined || raw);
      if (timedOut) {
        resolve({
          runId, provider, response, exitCode: null, durationMs: Date.now() - started,
          error: ENVELOPE_TIMEOUT_ERROR, events, firstEventMs, firstTextMs,
        });
        return;
      }
      const error = exitCode === 0 && !claudeResult?.isError
        ? undefined
        : stderrText.join("").trim() || (claudeResult?.isError ? claudeResult.response || "Claude reported an error" : `Provider exited with code ${exitCode}`);
      resolve({ runId, provider, response, exitCode, durationMs: Date.now() - started, ...(error ? { error } : {}), events, firstEventMs, firstTextMs });
    });
  });
}

/**
 * Signatures a provider CLI prints when its session has expired. These exit cleanly (code 0)
 * with a short "you're logged out" message instead of doing the actual work, so exitCode alone
 * can't catch it — observed live: codex's session expired mid-use and it printed "Not logged in
 * · Please run /login" with a clean exit, which ProviderRunner previously treated as SUCCESS.
 */
const AUTH_FAILURE_SIGNATURES = [
  "not logged in",
  "please run /login",
  "run /login",
  "run codex login",
  "run claude auth login",
  "please login",
  "authentication required",
  "401 unauthorized",
  "token expired",
  // Claude CLI wordings: an expired/revoked subscription OAuth token or a bad key surface as an
  // API error the CLI reports as the run's (is_error) result.
  "oauth token has expired",
  "oauth token has been revoked",
  "invalid api key",
  "invalid bearer token",
  "authentication_error",
  "api error: 401",
];

/**
 * True when `text` looks like an auth-failure message rather than real output. Matched
 * case-insensitively, and only trusted when either the WHOLE response is short (< 200 chars —
 * these messages are terse) or the response STARTS WITH the signature. That guard is what keeps
 * a long, normal reply that merely mentions e.g. "the login page" from tripping a false positive:
 * a 300-char answer discussing "login" somewhere in the middle never matches, but a bare
 * "Not logged in · Please run /login" (or any short reply carrying one of these phrases) does.
 * Exported for tests and reuse (e.g. surfacing a clear message to callers of read-only runs).
 */
export function isAuthFailureResponse(text: string): boolean {
  const trimmed = text.trim();
  if (!trimmed) return false;
  const lower = trimmed.toLowerCase();
  const short = trimmed.length < 200;
  return AUTH_FAILURE_SIGNATURES.some((signature) => lower.includes(signature) && (short || lower.startsWith(signature)));
}

/**
 * True when a finished run failed because its CLI is logged out — on a clean exit (the body is the
 * logout notice) AND on a failed one. Observed live 2026-10-04: a logged-out `claude -p` exits 1
 * with "Not logged in · Please run /login" on stdout and nothing on stderr, and in stream-json mode
 * that text is an `is_error` result. Evidence on a failed run is narrow on purpose — the CLI's own
 * words, never a model's: Claude's is_error result, the error/stderr text, or a stdout body that
 * carried no JSON events at all. An envelope timeout is never a logout.
 */
export function isAuthFailureRun(result: RunResult): boolean {
  if (result.error === ENVELOPE_TIMEOUT_ERROR) return false;
  const claude = result.provider === "claude" ? finalClaudeResult(result.events) : undefined;
  if (result.exitCode === 0 && !claude?.isError) return isAuthFailureResponse(result.response);
  if (claude?.isError) return isAuthFailureResponse(claude.response);
  if (isAuthFailureResponse(result.error ?? "")) return true;
  return !result.events.some((event) => event.parsed) && isAuthFailureResponse(result.response);
}

const CODEX_TOOL_ITEMS = new Set(["command_execution", "mcp_tool_call", "file_change", "web_search", "custom_tool_call"]);

/** True when the run's events show the model calling a tool (Claude tool_use, a Codex tool item). */
export function ranTools(events: ProviderEvent[]): boolean {
  return events.some((event) => {
    const parsed = event.parsed;
    if (!parsed) return false;
    if (parsed.type === "assistant") {
      const content = (parsed.message as Record<string, unknown> | undefined)?.content;
      return Array.isArray(content) && content.some((block) => {
        const type = (block as Record<string, unknown> | null)?.type;
        return type === "tool_use" || type === "server_tool_use";
      });
    }
    if (parsed.type === "item.started" || parsed.type === "item.completed") {
      const type = (parsed.item as Record<string, unknown> | undefined)?.type;
      return typeof type === "string" && CODEX_TOOL_ITEMS.has(type);
    }
    return false;
  });
}

/** The re-login command for each CLI, named in logout errors and notifications. */
export const RELOGIN_COMMAND: Record<ProviderName, string> = {
  codex: "codex login",
  claude: "claude auth login",
};

/** Repeated background jobs (mailwatch, etc.) hitting the same expired session shouldn't spam banners. */
const AUTH_NOTIFY_DEBOUNCE_MS = 10 * 60 * 1000;
const lastAuthNotifyAt = new Map<ProviderName, number>();

/**
 * Gates the "please re-login" notification to at most once per provider per 10 minutes.
 * Exported as the seam for tests (real notification delivery is not something a unit test
 * should trigger). Records `now` as the provider's last-notified time whenever it returns true.
 */
export function shouldNotifyAuthFailure(provider: ProviderName, now: number = Date.now()): boolean {
  const last = lastAuthNotifyAt.get(provider);
  if (last !== undefined && now - last < AUTH_NOTIFY_DEBOUNCE_MS) return false;
  lastAuthNotifyAt.set(provider, now);
  return true;
}

const lastLimitNotifyAt = new Map<ProviderName, number>();

/** Same debounce for "out of quota — the other CLI took over", tracked separately from logouts. */
export function shouldNotifyLimit(provider: ProviderName, now: number = Date.now()): boolean {
  const last = lastLimitNotifyAt.get(provider);
  if (last !== undefined && now - last < AUTH_NOTIFY_DEBOUNCE_MS) return false;
  lastLimitNotifyAt.set(provider, now);
  return true;
}

/**
 * Activity kinds for the failover story. Cast because `ActivityKind` lives in src/types.ts,
 * which this module does not own — ARCHITECT: add `| "provider.failover"` and
 * `| "provider.preflight-switch"` to that union and the casts can go away.
 */
export const FAILOVER_ACTIVITY_KIND = "provider.failover" as ActivityKind;
export const PREFLIGHT_ACTIVITY_KIND = "provider.preflight-switch" as ActivityKind;

/** Stamped on a RunResult that came from the OTHER CLI after the first one hit a wall. */
export interface FailoverAnnotation {
  from: ProviderName;
  to: ProviderName;
  reason: string;
  /** ISO instant the exhausted provider is expected back, when its CLI said so. */
  resetAt?: string;
}

/**
 * Which provider actually answered, and why it wasn't the first choice. `undefined` for a
 * normal single-provider run. Same out-of-band annotation idiom as `sessionReset`.
 */
export function failoverInfo(result: RunResult): FailoverAnnotation | undefined {
  return (result as { failover?: FailoverAnnotation }).failover;
}

export interface FallbackPolicy {
  /** `providers.fallback` — master switch, default ON. */
  fallback: boolean;
  /** `providers.fallbackPinned` — allow swapping a caller-pinned provider, default OFF. */
  fallbackPinned: boolean;
}

/**
 * Failover policy from `data/settings.json`:
 *
 *   { "providers": { "fallback": true, "fallbackPinned": false } }
 *
 * `fallback` defaults ON — running out of Claude tokens should quietly continue on Codex.
 * `fallbackPinned` defaults OFF on purpose: when a CALLER pinned the provider (the vision
 * classifier, the Codex-only mailwatch), that pin encodes a billing/policy decision, and
 * silently answering from the other subscription would move that spend onto the wrong
 * subscription. Operators who genuinely want pinned seats to roam must opt in.
 */
export function readFallbackPolicy(settingsPath: string): FallbackPolicy {
  const providers = readSettings(settingsPath).providers;
  const record = providers && typeof providers === "object" && !Array.isArray(providers)
    ? providers as Record<string, unknown>
    : {};
  return { fallback: record.fallback !== false, fallbackPinned: record.fallbackPinned === true };
}

/** Injected seams — production defaults spawn real CLIs, tests swap them for fakes. */
export interface ProviderRunnerDeps {
  /** Replaces the spawn-based `execute` (the only place a real subprocess is created). */
  execute?: typeof execute;
  /** Clock for cooldown math. */
  now?: () => Date;
  /** Operator notification for a logged-out CLI (defaults to the macOS banner). */
  notify?: ReminderNotifier;
  /** Pre-built cooldown ledger; defaults to `<dataDir>/provider-limits.json`. */
  limits?: ProviderLimitLedger;
}

export class ProviderRunner {
  private sessionManager?: SessionManager;
  private limitLedger?: ProviderLimitLedger;

  sessions(): SessionManager {
    this.sessionManager ||= new SessionManager(path.join(this.config.dataDir, "sessions.json"));
    return this.sessionManager;
  }

  /** The cooldown ledger backing failover. Public so a status surface can read it directly. */
  limits(): ProviderLimitLedger {
    this.limitLedger ||= new ProviderLimitLedger(this.limitsPath());
    return this.limitLedger;
  }

  private limitsPath(): string {
    return path.join(this.config.dataDir, LIMIT_LEDGER_FILE);
  }

  private settingsPath(): string {
    return this.config.settingsPath || path.join(this.config.dataDir, "settings.json");
  }

  private capabilitiesPath(): string {
    return path.join(this.config.dataDir, CAPABILITY_FILE);
  }

  /** The user's Codex config.toml text ("" when absent) — voice turns disable its mail MCP servers. */
  private readCodexConfig(): string {
    try { return readFileSync(path.join(process.env.CODEX_HOME || path.join(homedir(), ".codex"), "config.toml"), "utf8"); }
    catch { return ""; }
  }

  /** The configured primary provider (live: follows `henry provider <name>`). */
  primaryProvider(): ProviderName {
    return this.config.provider;
  }

  /** Peek/create the session a surfaced run() will use — lets callers slim resumed prompts. */
  acquireSession(surface: string, provider?: ProviderName): { id: string; fresh: boolean; provider: ProviderName } {
    const p = provider || this.config.provider;
    return { ...this.sessions().acquire(surface, p), provider: p };
  }

  private readonly admission: AdmissionController;
  private readonly executeFn: typeof execute;
  private readonly nowFn: () => Date;
  private readonly notifyFn: ReminderNotifier;

  constructor(
    private readonly config: HenryConfig,
    private readonly activity: ActivityLog,
    // Defaults to the process-wide controller so every runner (Luna, the agent,
    // the scheduler) shares one budget without changing its own constructor.
    admission: AdmissionController = sharedAdmissionController(),
    deps: ProviderRunnerDeps = {},
  ) {
    this.admission = admission;
    this.executeFn = deps.execute ?? execute;
    this.nowFn = deps.now ?? (() => new Date());
    this.notifyFn = deps.notify ?? notifyReminder;
    if (deps.limits) this.limitLedger = deps.limits;
    // Point the module-level status helpers (providerAvailable/limitState) at this runner's
    // ledger so `:status` can report provider health without reaching for a runner instance.
    configureProviderLimits(deps.limits?.path ?? this.limitsPath());
  }

  /**
   * Limit/availability verdict for a FAILED attempt. The envelope timeout is deliberately never
   * a limit (it is our own SIGTERM), and a spawn that never started is "unavailable", not quota.
   */
  private classifyFailure(result: RunResult, at: Date): LimitDetection {
    if (result.error === ENVELOPE_TIMEOUT_ERROR) return { limited: false };
    const neverStarted = result.exitCode === null && result.events.length === 0;
    if (neverStarted && detectMissingBinary(result.error)) {
      return { limited: true, kind: "unavailable", reason: `${result.provider} CLI could not be spawned (${result.error})` };
    }
    return detectRunLimit(result, at);
  }

  /** The message a caller gets instead of a doomed spawn: who is down, why, and until when. */
  private limitedMessage(
    state: LimitState,
    considered: ProviderName[],
    context: { pinned: boolean; policy: FallbackPolicy; lastError?: string },
  ): string {
    const head = describeLimited(state, considered);
    const pinnedNote = context.pinned && !context.policy.fallbackPinned
      ? ` This run pinned ${considered[0]}; set providers.fallbackPinned=true in data/settings.json to let pinned runs use the other CLI.`
      : "";
    const tail = context.lastError ? ` Last error: ${context.lastError.slice(0, 200)}` : "";
    return `${head}${pinnedNote}${tail}`;
  }

  private async recordFailover(
    from: ProviderName,
    to: ProviderName,
    reason: string,
    resetAt: string | undefined,
    options: RunOptions,
  ): Promise<void> {
    await this.activity.record(
      FAILOVER_ACTIVITY_KIND,
      `${from} → ${to}: ${reason}`,
      { from, to, reason, ...(resetAt ? { resetAt } : {}) },
      { provider: to, role: options.role },
    );
  }

  async run(prompt: string, inputOptions: RunOptions = {}): Promise<RunResult> {
    const at = this.nowFn();
    // PUBLIC RAIL: a process that already serves a public turn never starts another run, and a
    // public run never carries a session, connector, schema, or the voice path's overrides.
    if (isPublicTurn() && !inputOptions.publicTurn) {
      return { runId: randomUUID(), provider: inputOptions.provider || this.config.provider, response: "", exitCode: null, durationMs: 0, error: PUBLIC_TURN_NESTED_REFUSAL, events: [] };
    }
    const options: RunOptions = inputOptions.publicTurn
      ? { ...inputOptions, readOnly: true, surface: undefined, session: undefined, connector: undefined, outputSchemaPath: undefined, voiceTurn: false }
      : inputOptions;
    if (options.publicTurn && !options.cwd) throw new Error("A public turn needs an explicit scratch cwd.");
    const ledger = this.limits();
    const policy = readFallbackPolicy(this.settingsPath());
    // A caller-set provider is a PIN (a billing/policy decision) unless the caller marks it
    // soft — see RunOptions.pin and readFallbackPolicy. `config.provider` is only the default
    // and may always roam. Read-only runs roam too: Claude runs them under dontAsk with a
    // read-only tool allowlist (claudeArgs), the counterpart of Codex's read-only sandbox.
    const isPinned = options.provider !== undefined && options.pin !== "soft";
    const preferred = options.provider || this.config.provider;
    const alternate: ProviderName = preferred === "codex" ? "claude" : "codex";
    const roams = policy.fallback && (!isPinned || (options.pin !== "hard" && policy.fallbackPinned));
    const candidates: ProviderName[] = roams ? [preferred, alternate] : [preferred];

    // CONNECTOR GATE: a Gmail run may only land on a CLI that can reach Gmail. Codex's connector
    // is the long-standing default; Claude's must be proven by its own headless init event, or a
    // model without the tool would answer "no matching mail" and be believed.
    const capabilityFile = this.capabilitiesPath();
    // VOICE RAIL (connectors): a voice turn's Codex run loses every sending connector tool. The
    // env flag (execute()) covers Henry's own approve/send paths; this covers the connector itself.
    const voiceTurn = !options.publicTurn && (options.voiceTurn === true || isVoiceTurn());
    const codexVoiceConfig = voiceTurn ? codexVoiceTurnOverrides(this.readCodexConfig()) : undefined;
    // Gmail access levels (capabilities.ts): "send" only for the approved-send role, never on a
    // voice turn. Every other Claude run is denied the delivering Gmail tools — probed names plus
    // a static fallback when the cache is empty.
    const gmailAccess = gmailAccessFor(options, { voiceTurn });
    const claudeGmail = readCapabilities(capabilityFile).claude?.gmail;
    const claudeTools = gmailAccess ? gmailToolAccess(claudeGmail, gmailAccess) : undefined;
    const claudeDenied = claudeGmailDeniedTools(claudeGmail, gmailAccess, claudeTools);
    const claudeMcpConfig = options.mcpConfigPath ?? (gmailAccess ? ensureClaudeGmailMcpConfig(this.config.dataDir) : undefined);
    const connectorNote = gmailAccess && !claudeTools && candidates.includes("claude") ? describeClaudeGmail(claudeGmail) : undefined;
    const sequence = connectorNote ? candidates.filter((provider) => provider !== "claude") : candidates;

    // PRE-FLIGHT (§5): a CLI already known to be out of quota is dropped — spending a spawn and
    // an envelope on a guaranteed refusal helps nobody. SOFT cooldowns (logged out, binary
    // missing) only demote: the operator may have re-logged in a second ago.
    // One ledger snapshot for the whole planning phase (the loop re-reads as it marks).
    const state = ledger.state(at);
    const eligible = sequence.filter((provider) => state[provider]?.kind !== "limit");
    const order: ProviderName[] = [
      ...eligible.filter((provider) => state[provider] === undefined),
      ...eligible.filter((provider) => state[provider] !== undefined),
    ];

    if (!sequence.length) {
      const refused: RunResult = {
        runId: randomUUID(), provider: preferred, response: "", exitCode: null, durationMs: 0,
        error: connectorNote ?? "No provider was available", events: [],
      };
      await this.activity.record(
        "run.failed",
        "No provider can reach the required connector",
        { error: refused.error, connector: options.connector ?? null },
        { runId: refused.runId, provider: preferred, role: options.role },
      );
      return refused;
    }

    if (!order.length) {
      const message = `${this.limitedMessage(state, sequence, { pinned: isPinned, policy })}${connectorNote ? ` ${connectorNote}` : ""}`;
      const refused: RunResult = {
        runId: randomUUID(), provider: sequence[0], response: "", exitCode: null, durationMs: 0,
        error: message, events: [], limited: true,
      };
      await this.activity.record(
        "run.failed",
        "No provider available: every candidate is out of quota",
        { error: message, limited: true, considered: sequence, limits: state },
        { runId: refused.runId, provider: sequence[0], role: options.role },
      );
      return refused;
    }

    if (order[0] !== sequence[0]) {
      const skipped = sequence[0];
      const entry = state[skipped];
      await this.activity.record(
        PREFLIGHT_ACTIVITY_KIND,
        `Starting on ${order[0]}: ${skipped} is ${entry?.kind === "limit" ? "out of quota" : "unavailable"} until ${entry?.until}`,
        { from: skipped, to: order[0], reason: entry?.reason, kind: entry?.kind, until: entry?.until },
        { provider: order[0], role: options.role },
      );
    }

    const envelopeMs = options.timeoutMs ?? DEFAULT_ENVELOPE_MS;
    let last: RunResult | undefined;
    /** Set once the first CLI bails out, so the answer can be stamped with who actually ran. */
    let handoff: FailoverAnnotation | undefined;
    const claudeTuning = claudeTuningFromEnv();
    const routeModels = {
      codexModel: this.config.codexModel,
      codexT0Model: this.config.codexT0Model,
      codexT2Model: this.config.codexT2Model,
      codexResumeTailorModel: this.config.codexResumeTailorModel,
      codexApplicationReviewModel: this.config.codexApplicationReviewModel,
      codexApplicationManagerModel: this.config.codexApplicationManagerModel,
      claudeModel: this.config.claudeModel,
      claudeT0Model: this.config.claudeT0Model,
      claudeT2Model: this.config.claudeT2Model,
      claudeResumeTailorModel: claudeTuning.claudeResumeTailorModel,
      claudeApplicationReviewModel: claudeTuning.claudeApplicationReviewModel,
      claudeApplicationManagerModel: claudeTuning.claudeApplicationManagerModel,
    };
    // STREAMING: every Claude run speaks stream-json, as every Codex run speaks JSONL — the
    // dashboard's token stream, the voice `gathering` tool-start signal, and the run timings all
    // read events. Text deltas are added for live conversation surfaces (a surface session or a
    // voice turn), where the first words matter; a schema run never streams partial JSON.
    const claudePartial = Boolean(options.surface || voiceTurn) && !options.outputSchemaPath;
    // LEAN: honoured only where it cannot remove something the run needs — a connector run keeps
    // its MCP servers unless it has its own config (a Gmail run gets the Henry-owned one).
    const claudeLean = options.lean === true && (!options.connector || Boolean(claudeMcpConfig));
    // A run without the operator's MCP servers proves nothing about their Gmail connector.
    const claudeInitProvesGmail = Boolean(options.connector || options.outputSchemaPath) && (!claudeLean || Boolean(claudeMcpConfig));

    for (let index = 0; index < order.length; index++) {
      const provider = order[index];
      const next: ProviderName | undefined = order[index + 1];
      // Surface sessions: reuse the caller's precomputed session when it matches
      // this provider; a fallback provider gets its own surface session instead.
      const session = options.surface
        ? (options.session && options.session.provider === provider
            ? { id: options.session.id, fresh: options.session.fresh }
            : this.sessions().acquire(options.surface, provider))
        : undefined;
      const publicModel = options.publicTurn ? options.publicTurn.models?.[provider] ?? resolveProviderRoute(provider, {
        tier: options.tier,
        codexModel: this.config.codexModel, codexT0Model: this.config.codexT0Model, codexT2Model: this.config.codexT2Model,
        claudeModel: this.config.claudeModel, claudeT0Model: this.config.claudeT0Model, claudeT2Model: this.config.claudeT2Model,
      }).model : undefined;
      const args = options.publicTurn
        ? (provider === "claude"
          ? publicClaudeArgs(prompt, options.publicTurn.systemPrompt, { model: publicModel })
          : publicCodexArgs(`${options.publicTurn.systemPrompt}\n\n${prompt}`, { model: publicModel, effort: "low" }))
        : buildProviderArgs(provider, prompt, {
        // An approved send on Claude runs under dontAsk with its exact allowlist (claudeExactTools):
        // no shell, no edits, no web.
        readOnly: options.readOnly === true || (provider === "claude" && gmailAccess === "send"),
        tier: options.tier,
        role: options.role,
        ...routeModels,
        session,
        outputSchemaPath: options.outputSchemaPath,
        ...(provider === "claude" ? {
          claudeEfforts: claudeTuning.efforts,
          claudeJsonSchema: options.outputSchemaPath ? compactSchema(options.outputSchemaPath) : undefined,
          claudeStreamJson: true,
          claudeIncludePartialMessages: claudePartial,
          claudeAllowedTools: claudeTools?.allowed,
          claudeDisallowedTools: claudeDenied.length ? claudeDenied : undefined,
          claudeExactTools: gmailAccess === "send",
          claudeLean,
          claudeMcpConfigPath: claudeMcpConfig,
        } : { codexExtraConfig: codexVoiceConfig }),
      });
      const route = resolveProviderRoute(provider, { tier: options.tier, role: options.role, ...routeModels });
      const cwd = options.cwd || this.config.rootDir;
      const decision = await this.admission.waitForSlot({ provider, tier: route.tier, timeoutMs: envelopeMs, label: options.role });
      const queued = decision.queuedMs >= QUEUE_NOTICE_MS;

      if (!decision.admitted) {
        const error = decision.reason === "pressure"
          ? "admission refused: memory pressure critical"
          : "admission refused: timed out waiting for a provider slot";
        await this.activity.record(
          "run.started",
          `Refused ${provider} spawn (${decision.reason})`,
          {
            cwd, tier: route.tier, requestedTier: options.tier ?? null, model: route.model ?? null,
            role: options.role ?? null, roleModelOverride: route.roleModelOverride,
            queuedMs: decision.queuedMs, queued: true, refused: decision.reason, pressure: decision.pressure,
          },
          { provider, role: options.role },
        );
        last = { runId: randomUUID(), provider, response: "", exitCode: null, durationMs: decision.queuedMs, error, events: [] };
        await this.activity.record("run.failed", `${provider} not admitted; considering fallback`, { error }, { runId: last.runId, provider, role: options.role });
        continue;
      }

      await this.activity.record(
        "run.started",
        `Starting ${provider} run`,
        {
          cwd, tier: route.tier, requestedTier: options.tier ?? null, model: (options.publicTurn ? publicModel : route.model) ?? null,
          role: options.role ?? null, roleModelOverride: route.roleModelOverride,
          promptBuildMs: options.promptBuildMs ?? null, queuedMs: decision.queuedMs, ...(queued ? { queued: true } : {}),
        },
        { provider, role: options.role },
      );
      let result: RunResult;
      try {
        result = await this.executeFn(provider, args, cwd, provider, { ...options, voiceTurn, timeoutMs: envelopeMs });
      } finally {
        decision.slot.release();
      }
      if (options.publicTurn) {
        // Output-side rail: an answer produced with a tool call (or with a tool merely loaded) is
        // never handed to a visitor. This is configuration drift, not a quota problem, so it
        // neither fails over nor parks the provider.
        const violation = publicTurnViolation(provider, result.events);
        if (violation) {
          result = { ...result, response: "", error: `public sandbox violation: ${violation}` };
          await this.activity.record("run.failed", "Public turn discarded: sandbox violation", { error: result.error, public: true }, { runId: result.runId, provider, role: options.role });
          return result;
        }
      }
      if (provider === "claude" && !options.publicTurn && claudeInitProvesGmail) {
        // A connector or schema run re-proves the Gmail connector from its init event (the set of
        // runs that streamed JSON before every Claude run did). A run that needed Gmail and could
        // not reach it must not hand back an answer composed without the tool.
        const proven = recordClaudeInit(capabilityFile, result.events, at);
        if (gmailAccess && proven && !gmailToolAccess(proven, gmailAccess)) {
          const connectorError = describeClaudeGmail(proven);
          result = { ...result, error: connectorError };
          last = result;
          await this.activity.record(
            "run.failed",
            "claude cannot reach Gmail; discarding its answer",
            { error: connectorError, connector: "gmail" },
            { runId: result.runId, provider, role: options.role },
          );
          if (!next) break;
          continue;
        }
      }
      if (isAuthFailureRun(result)) {
        // A "you're logged out" body is a FAILURE, not success — on a clean exit or a failed one
        // (a logged-out claude exits 1). The caller must not mistake it for real output, and the
        // next provider in sequence (if any) gets a turn exactly like a nonzero exit would trigger.
        const authError = `${provider} session logged out — run \`${RELOGIN_COMMAND[provider]}\` to re-auth`;
        result = { ...result, error: authError };
        last = result;
        // §6: logged out counts as UNAVAILABLE, not a crash loop. A SHORT cooldown stops every
        // background job from re-spawning the same dead session, while still letting a
        // last-resort attempt through the moment there is no alternative (the operator may have
        // re-logged in seconds ago).
        ledger.markLimited(provider, { limited: true, kind: "auth", reason: authError }, at);
        await this.activity.record(
          "run.failed",
          `${provider} session expired; considering fallback`,
          { error: authError, authFailure: true },
          { runId: result.runId, provider, role: options.role },
        );
        if (shouldNotifyAuthFailure(provider)) {
          const fallbackNote = next ? `Falling back to ${next}.` : "No fallback available.";
          void this.notifyFn(
            `⚠️ ${provider} session logged out — run \`${RELOGIN_COMMAND[provider]}\` to re-auth. ${fallbackNote}`,
            "Henry needs re-login",
          ).catch(() => undefined);
        }
        if (!next) break;
        // A token can expire MID-RUN, after a writable run already ran tools: re-running that
        // prompt on the other CLI could apply the work twice (same rule as the generic failure).
        if (!options.readOnly && ranTools(result.events)) {
          await this.activity.record(
            "run.failed",
            `${provider} logged out mid-run; not re-running a writable task on ${next}`,
            { error: authError, partial: true },
            { runId: result.runId, provider, role: options.role },
          );
          break;
        }
        await this.recordFailover(provider, next, authError, undefined, options);
        handoff = { from: provider, to: next, reason: authError };
        continue;
      }
      // CLEAN-EXIT LIMIT TRAP: both CLIs have been seen printing "usage limit reached · resets
      // 3pm" as the ANSWER and exiting 0. Only the (terse) body counts as evidence on a clean
      // exit — a stderr retry-warning on an otherwise successful run must never park a healthy
      // provider. A failed attempt gets the full evidence set (error + stderr + short stdout).
      // A Claude `is_error` result is the CLI reporting a failure even on exit 0 — never an answer.
      const claudeErrored = provider === "claude" && finalClaudeResult(result.events)?.isError === true;
      const answered = result.exitCode === 0 && !claudeErrored && result.response.trim().length > 0;
      const detection = answered ? detectRunLimit({ response: result.response }, at) : this.classifyFailure(result, at);
      if (answered && detection.limited) result = { ...result, error: detection.reason ?? "provider limit reached" };
      last = result;
      if (answered && !detection.limited) {
        // Fallback-freshness signal (audit 2026-08-09 L2): the caller built a slim
        // "session resumed" prompt for the PRIMARY provider's resumed session, but
        // this (fallback) provider started a FRESH session that has none of the
        // static blocks. Reuse the sessionReset retry channel so the caller
        // rebuilds the full prompt once.
        if (session?.fresh && options.session && !options.session.fresh) {
          (result as { sessionReset?: boolean }).sessionReset = true;
        }
        // This CLI just produced real work: whatever cooldown it carried is stale.
        ledger.clear(provider, at);
        // Annotate WHO answered when it wasn't the first choice, so callers (and the REPL
        // banner) can say "Claude was out of tokens — Codex answered".
        if (handoff) (result as { failover?: FailoverAnnotation }).failover = { ...handoff, to: provider };
        if (options.surface && session) {
          if (provider === "codex" && session.fresh) {
            // Codex mints its own id (thread.started event) — store the REAL one for resume.
            const threadEvent = result.events.find((e) => e.parsed && (e.parsed as Record<string, unknown>).type === "thread.started");
            const threadId = threadEvent && String((threadEvent.parsed as Record<string, unknown>).thread_id || "");
            if (threadId) this.sessions().updateId(options.surface, provider, threadId);
          }
          this.sessions().markUsed(options.surface, provider);
        }
        await this.activity.record("run.completed", `${provider} completed`, {
          durationMs: result.durationMs,
          firstEventMs: result.firstEventMs ?? null,
          firstTextMs: result.firstTextMs ?? null,
          tier: options.tier,
          promptBuildMs: options.promptBuildMs ?? null,
          promptChars: prompt.length,
          ...(handoff ? { failoverFrom: handoff.from } : {}),
        }, { runId: result.runId, provider, role: options.role });
        return result;
      }
      if (options.surface && session && !session.fresh) {
        // A failed resumed turn may mean the provider evicted the session — reset
        // so the caller's retry (or next turn) starts fresh instead of looping.
        // The failover retry below therefore always runs on a FRESH session with the full
        // prompt: a resumed session id cannot cross providers.
        this.sessions().reset(options.surface, provider);
        (result as { sessionReset?: boolean }).sessionReset = true;
      }
      if (detection.limited) {
        // §2 + §3: park this CLI until its reset, then hand the SAME prompt to the other one
        // (once — `order` holds at most two entries).
        const entry = ledger.markLimited(provider, detection, at);
        await this.activity.record(
          "run.failed",
          `${provider} ${entry.kind === "limit" ? "is out of quota" : "is unavailable"} until ${entry.until}`,
          {
            error: result.error, limited: true, kind: entry.kind, matched: detection.matched,
            reason: entry.reason, until: entry.until, parsedReset: entry.parsedReset === true,
          },
          { runId: result.runId, provider, role: options.role },
        );
        if (next) {
          await this.recordFailover(provider, next, entry.reason, entry.until, options);
          if (shouldNotifyLimit(provider)) {
            void this.notifyFn(
              `⚠️ ${provider} is out of quota until ${entry.until}. ${next} is taking over.`,
              "Henry switched provider",
            ).catch(() => undefined);
          }
          handoff = { from: provider, to: next, reason: entry.reason, resetAt: entry.until };
          continue;
        }
        // Nothing left to try: say who is down and when the earliest one returns.
        // `limited` marks this as "out of quota", not "the work broke", so a caller can
        // keep the task and resume it instead of discarding it as a failed answer.
        last = {
          ...result,
          error: `${this.limitedMessage(ledger.state(at), sequence, { pinned: isPinned, policy, lastError: result.error })}${connectorNote ? ` ${connectorNote}` : ""}`,
          limited: true,
        };
        break;
      }
      // A writable run that already produced output may have edited files or called tools.
      // Re-running the same prompt on the other CLI could apply that work twice, so hand back
      // the partial result instead. Quota, logout and refused spawns are handled above.
      if (next && !options.readOnly && result.events.some((event) => event.stream === "stdout")) {
        await this.activity.record(
          "run.failed",
          `${provider} failed mid-run; not re-running a writable task on ${next}`,
          { error: result.error, partial: true },
          { runId: result.runId, provider, role: options.role },
        );
        break;
      }
      await this.activity.record("run.failed", `${provider} failed; considering fallback`, { error: result.error }, { runId: result.runId, provider, role: options.role });
    }
    return last || {
      runId: randomUUID(), provider: preferred, response: "", exitCode: null, durationMs: 0,
      error: "No provider was available", events: [],
    };
  }
}
