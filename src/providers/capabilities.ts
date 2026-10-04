import { chmodSync, mkdirSync, readFileSync, writeFileSync } from "node:fs";
import path from "node:path";
import type { ProviderEvent } from "../types.ts";

/**
 * Connector capabilities per provider CLI — "can this CLI actually reach Gmail right now?".
 *
 * Claude reaches Gmail through a Henry-owned MCP config (claudeGmailMcpConfig below): the same
 * local Gmail MCP server the owner's Codex config registers, passed per run with `--mcp-config`
 * so Henry never edits the Claude CLI's own configuration. Claude's connector is PROVEN per
 * machine: every headless Claude run that streams JSON opens with a `system/init` event listing
 * its MCP servers (with status) and tool names, and that evidence is cached in
 * `data/provider-capabilities.json`. A Gmail run may only land on Claude when that evidence says
 * the connector is connected — a model without the tool would otherwise answer "no matching
 * mail", and mailwatch would believe it.
 *
 * Interactive `claude mcp list` can report a connector as connected while headless `claude -p`
 * still sees `needs-auth`; only the headless init event counts here.
 */

export type ConnectorName = "gmail";
/**
 * How much of the Gmail connector a run may use. "read" never mutates; "draft" adds draft
 * creation; "send" exists for exactly one role — the approved-send executor — and adds only the
 * delivering tool, never drafts, labels, filters, or deletes.
 */
export type GmailAccess = "read" | "draft" | "send";

export const CAPABILITY_FILE = "provider-capabilities.json";
/** The Henry-owned Claude MCP config, generated at runtime into the (git-ignored) data dir. */
export const CLAUDE_GMAIL_MCP_FILE = "claude-gmail-mcp.json";
/** Server name in that config; Claude exposes its tools as `mcp__gmail__<tool>`. */
export const HENRY_GMAIL_SERVER = "gmail";
/** The local Gmail MCP server package — the same one the owner's Codex config.toml launches. */
export const GMAIL_MCP_PACKAGE = "@gongrzhe/server-gmail-autoauth-mcp";
/** The only role that may receive Gmail send access (src/integrations/gmail.ts sendApproved). */
export const GMAIL_SEND_ROLE = "gmail-approved-send";

export interface ConnectorCapability {
  /** MCP server status from the init event: "connected", "needs-auth", "pending", "failed", or "absent". */
  status: string;
  /** Every tool name the connector exposed on that run. */
  tools: string[];
  checkedAt: string;
  /** The MCP server the evidence came from (absent in caches written before it was recorded). */
  server?: string;
}

export interface CapabilityState {
  claude?: { gmail?: ConnectorCapability };
}

/** Gmail tools that change the mailbox (or the disk). Anything matching is never allowed on a read-only run. */
const GMAIL_WRITE = /send|draft|create|modify|update|delete|trash|label|archive|batch|move|mark|remove|forward|reply|download/i;
/** Draft-creating tools, allowed only on a drafting run. */
const GMAIL_DRAFT = /draft/i;
/**
 * Tools that deliver mail or set up delivery (a filter can auto-forward). Denied on every Claude
 * run except the approved-send executor's.
 */
const GMAIL_DELIVER = /send|forward|reply|filter/i;
/** Of the delivering tools, the ones an approved send may call: a plain send or in-thread reply. */
const GMAIL_SEND_ALLOWED = /send|reply/i;
const GMAIL_SEND_EXCLUDED = /draft|forward|filter|batch/i;

/**
 * Delivering tool names denied even before any headless probe has cached real names: the local
 * Gmail MCP server's sender and filter tools, and the likely claude.ai Gmail connector names.
 * Denying a tool that does not exist is harmless; missing one that does is not.
 */
export const CLAUDE_GMAIL_SEND_FALLBACK = [
  `mcp__${HENRY_GMAIL_SERVER}__send_email`,
  `mcp__${HENRY_GMAIL_SERVER}__create_filter`,
  `mcp__${HENRY_GMAIL_SERVER}__create_filter_from_template`,
  "mcp__claude_ai_Gmail__send_message",
  "mcp__claude_ai_Gmail__send_email",
  "mcp__claude_ai_Gmail__send_draft",
  "mcp__claude_ai_Gmail__reply_to_message",
  "mcp__claude_ai_Gmail__forward_message",
];

export function readCapabilities(filePath: string): CapabilityState {
  try {
    const parsed: unknown = JSON.parse(readFileSync(filePath, "utf8"));
    return parsed && typeof parsed === "object" && !Array.isArray(parsed) ? parsed as CapabilityState : {};
  } catch {
    return {};
  }
}

function writeCapabilities(filePath: string, state: CapabilityState): void {
  try {
    mkdirSync(path.dirname(path.resolve(filePath)), { recursive: true, mode: 0o700 });
    writeFileSync(filePath, `${JSON.stringify(state, null, 2)}\n`, { encoding: "utf8", mode: 0o600 });
  } catch {
    // A read-only data dir leaves Claude unproven, which fails closed for Gmail runs.
  }
}

/**
 * The Claude `--mcp-config` document that registers the local Gmail MCP server under
 * HENRY_GMAIL_SERVER. It carries only the launch command: the server reads its own OAuth files
 * from the owner's home directory, so no credential, token, or path is ever copied in here.
 */
export function claudeGmailMcpConfig(): { mcpServers: Record<string, { type: "stdio"; command: string; args: string[] }> } {
  return { mcpServers: { [HENRY_GMAIL_SERVER]: { type: "stdio", command: "npx", args: [GMAIL_MCP_PACKAGE] } } };
}

/**
 * Writes the Henry-owned Gmail MCP config into `dataDir` (mode 0600) and returns its path, or
 * undefined when it cannot be written — the Claude run then has no Gmail server, its init event
 * says so, and the Gmail work fails closed.
 */
export function ensureClaudeGmailMcpConfig(dataDir: string): string | undefined {
  const text = `${JSON.stringify(claudeGmailMcpConfig(), null, 2)}\n`;
  try {
    const filePath = path.join(dataDir, CLAUDE_GMAIL_MCP_FILE);
    let current: string | undefined;
    try { current = readFileSync(filePath, "utf8"); } catch { current = undefined; }
    if (current !== text) {
      mkdirSync(path.resolve(dataDir), { recursive: true, mode: 0o700 });
      writeFileSync(filePath, text, { encoding: "utf8", mode: 0o600 });
    }
    chmodSync(filePath, 0o600);
    return filePath;
  } catch {
    return undefined;
  }
}

/** The `system/init` event a stream-json Claude run opens with, if the run got that far. */
export function claudeInitEvent(events: ProviderEvent[]): Record<string, unknown> | undefined {
  return events.find((event) => event.parsed?.type === "system" && event.parsed?.subtype === "init")?.parsed;
}

/** Claude's tool-name prefix for an MCP server name ("claude.ai Gmail" → "mcp__claude_ai_Gmail__"). */
function toolPrefix(server: string): string {
  return `mcp__${server.replace(/[^A-Za-z0-9_-]/g, "_")}__`;
}

/**
 * Caches what one Claude run proved about its Gmail connector and returns THIS run's evidence,
 * or undefined when the run carried no init event (plain-text runs never do).
 *
 * The Henry-owned server is preferred when the run loaded it; a connected server beats one that
 * is not. A run that never loaded the Henry-owned server (an ordinary chat turn) does not
 * overwrite evidence that came from it, so a chat turn cannot un-prove the Gmail path.
 */
export function recordClaudeInit(filePath: string, events: ProviderEvent[], now: Date = new Date()): ConnectorCapability | undefined {
  const init = claudeInitEvent(events);
  if (!init) return undefined;
  const servers = (Array.isArray(init.mcp_servers) ? init.mcp_servers as Array<{ name?: unknown; status?: unknown }> : [])
    .filter((entry): entry is { name: string; status?: unknown } => typeof entry.name === "string" && /gmail/i.test(entry.name));
  const henry = servers.find((entry) => entry.name === HENRY_GMAIL_SERVER);
  const connected = (entry: { status?: unknown } | undefined) => entry?.status === "connected";
  const server = [henry, ...servers].find(connected) ?? henry ?? servers[0];
  const gmailTools = (Array.isArray(init.tools) ? init.tools : [])
    .filter((tool): tool is string => typeof tool === "string" && tool.startsWith("mcp__") && /gmail/i.test(tool));
  const own = server ? gmailTools.filter((tool) => tool.startsWith(toolPrefix(server.name))) : [];
  const capability: ConnectorCapability = {
    status: typeof server?.status === "string" ? server.status : "absent",
    tools: own.length ? own : gmailTools,
    checkedAt: now.toISOString(),
    ...(server ? { server: server.name } : {}),
  };
  const state = readCapabilities(filePath);
  const cached = state.claude?.gmail;
  const keepsHenryEvidence = !henry && cached?.server === HENRY_GMAIL_SERVER;
  if (!keepsHenryEvidence) writeCapabilities(filePath, { ...state, claude: { ...state.claude, gmail: capability } });
  return capability;
}

/**
 * The Gmail access a run gets: none without the Gmail connector, "read" for read-only runs,
 * "send" only for the approved-send role (and never on a voice turn), "draft" otherwise.
 */
export function gmailAccessFor(
  options: { connector?: ConnectorName; readOnly?: boolean; role?: string },
  context: { voiceTurn?: boolean } = {},
): GmailAccess | undefined {
  if (options.connector !== "gmail") return undefined;
  if (options.readOnly) return "read";
  if (options.role === GMAIL_SEND_ROLE && !context.voiceTurn) return "send";
  return "draft";
}

/**
 * The exact Gmail tool allow/deny lists for a Claude run, or undefined when the connector is not
 * proven usable (not connected, no read tool, or — for "send" — no delivering tool). Read access
 * gets only non-mutating tools; draft access adds draft tools; send access adds only the plain
 * send/reply tool. Every other tool the connector exposes is denied.
 */
export function gmailToolAccess(
  capability: ConnectorCapability | undefined,
  access: GmailAccess,
): { allowed: string[]; denied: string[] } | undefined {
  if (!capability || capability.status !== "connected") return undefined;
  const read = capability.tools.filter((tool) => !GMAIL_WRITE.test(tool) && !GMAIL_DELIVER.test(tool));
  if (!read.length) return undefined;
  const extra = access === "draft"
    ? capability.tools.filter((tool) => GMAIL_DRAFT.test(tool) && !GMAIL_DELIVER.test(tool))
    : access === "send"
      ? capability.tools.filter((tool) => GMAIL_SEND_ALLOWED.test(tool) && !GMAIL_SEND_EXCLUDED.test(tool))
      : [];
  if (access === "send" && !extra.length) return undefined;
  const allowed = [...read, ...extra];
  return { allowed, denied: capability.tools.filter((tool) => !allowed.includes(tool)) };
}

/**
 * Claude Gmail tools that deliver mail: every delivering tool the cached headless proof lists,
 * plus the static fallback names, so an empty or stale cache still denies them.
 */
export function claudeGmailSendTools(capability: ConnectorCapability | undefined): string[] {
  return [...new Set([...(capability?.tools ?? []).filter((tool) => GMAIL_DELIVER.test(tool)), ...CLAUDE_GMAIL_SEND_FALLBACK])];
}

/**
 * `--disallowedTools` entries for one Claude run. Every run that is not the approved-send
 * executor — chat, voice, scheduled, writable, read-only, drafting — is denied every delivering
 * Gmail tool. A connector run is additionally denied whatever its access level does not allow.
 */
export function claudeGmailDeniedTools(
  capability: ConnectorCapability | undefined,
  access: GmailAccess | undefined,
  tools?: { denied: string[] },
): string[] {
  if (access === "send") return tools?.denied ?? [];
  return [...new Set([...(tools?.denied ?? []), ...claudeGmailSendTools(capability)])];
}

/** Operator-facing reason Claude was not used for a Gmail run. */
export function describeClaudeGmail(capability: ConnectorCapability | undefined): string {
  const state = capability
    ? `reported ${capability.status}${capability.server ? ` (server ${capability.server})` : ""} at ${capability.checkedAt}`
    : "has never been checked";
  return `Claude's Gmail connector ${state}. Henry launches the local Gmail MCP server (${GMAIL_MCP_PACKAGE}) for Claude; make sure its OAuth setup is complete (see docs/modules/gmail.md), then run \`henry provider check\`.`;
}

/**
 * Codex's curated Gmail app (plugin `gmail@openai-curated`, `.app.json` → this connector id).
 * The id is OpenAI's, not per-user, so the override below is portable.
 */
export const CODEX_GMAIL_APP_ID = "connector_2128aebfecb84f64a069897515042a44";
/** The Gmail app's delivering tools (all annotated openWorldHint: true in the Codex tool cache). */
export const CODEX_GMAIL_SEND_TOOLS = ["gmail.send_email", "gmail.send_draft", "gmail.forward_emails"];

/**
 * `-c` overrides that make a VOICE-TURN Codex run unable to send, whatever the prompt says.
 *
 * - Every Codex app (connector) loses its open-world and destructive tools — `_default` for all
 *   apps, and the Gmail app explicitly (a per-app table would otherwise shadow `_default`). In the
 *   Gmail app every sending tool is open-world and every read tool is not, so reads and drafts keep
 *   working while send/forward/delete are gone. The three send tools are also disabled by name, so
 *   the rail does not rest on annotations alone.
 * - Any user-defined MCP server whose name mentions mail is disabled outright: Henry cannot know
 *   its tool names (e.g. a local gmail MCP exposing send_email), so it fails closed. Only servers
 *   that actually exist in the user's config.toml are named — Codex rejects an override that
 *   creates a server table with no transport.
 * - HENRY_VOICE_TURN=1 is pinned into the shell environment policy, so the model's shell commands
 *   (and every `henry …` they run) carry the flag even under a restrictive `inherit` setting.
 */
export function codexVoiceTurnOverrides(codexConfigToml = ""): string[] {
  const app = `apps.${CODEX_GMAIL_APP_ID}`;
  const overrides = [
    "apps._default.open_world_enabled=false",
    "apps._default.destructive_enabled=false",
    `${app}.open_world_enabled=false`,
    `${app}.destructive_enabled=false`,
    ...CODEX_GMAIL_SEND_TOOLS.map((tool) => `${app}.tools."${tool}".enabled=false`),
    ...codexMailServers(codexConfigToml).map((name) => `mcp_servers.${/^[A-Za-z0-9_-]+$/.test(name) ? name : JSON.stringify(name)}.enabled=false`),
    'shell_environment_policy.set.HENRY_VOICE_TURN="1"',
  ];
  return overrides.flatMap((override) => ["-c", override]);
}

/** Names of `[mcp_servers.<name>]` tables in a Codex config.toml whose name mentions mail. */
export function codexMailServers(codexConfigToml: string): string[] {
  const names = new Set<string>();
  for (const match of codexConfigToml.matchAll(/^\s*\[mcp_servers\.(?:"([^"]+)"|([A-Za-z0-9_-]+))\]\s*$/gm)) {
    const name = match[1] ?? match[2];
    if (name && /mail/i.test(name)) names.add(name);
  }
  return [...names];
}
