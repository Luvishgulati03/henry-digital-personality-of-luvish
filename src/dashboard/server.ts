import http from "node:http";
import crypto from "node:crypto";
import fs from "node:fs/promises";
import path from "node:path";
import { spawn } from "node:child_process";
import { fileURLToPath } from "node:url";
import { DASHBOARD_HTML } from "./page.ts";
import {
  clearLoginFailures, clearedSessionCookie, endSession, issueSession, loginLockedFor, ownerAccountExists, readSession,
  recordLoginFailure, requireRole, verifyLogin, OWNER_USERNAME, type Role, type SessionUser,
} from "./auth.ts";
import { RemoteLoginAlerts, remoteAdminEnabled } from "./remote-admin.ts";
import { KnowledgeBase } from "../knowledge/store.ts";
import { sampleResources } from "./resources.ts";
import { sharedAdmissionController } from "../orchestration/admission.ts";
import { sharedAgentRegistry } from "../orchestration/agent-registry.ts";
import { domainPolicy, setDomainEnabled } from "../knowledge/gate.ts";
import { executeExplicitApproval, explicitApprovalTarget } from "../approval/explicit.ts";
import { VOICE_TURN_IN_FLIGHT_REFUSAL } from "../guardrails.ts";
import { ConversationStore, type ChatAttachmentRef } from "./conversations.ts";
import { listSkills, loadSkill, skillGuidanceBlock } from "./skills.ts";
import {
  ALLOWED_IMAGE_TYPES, MAX_ATTACHMENT_BYTES, attachmentPath, attachmentPromptBlock,
  purgeAttachments, readAttachment, saveAttachment, sanitizeFileName,
} from "./attachments.ts";
import { CHAT_COMMANDS, parseCommand, unescapeMessage, unknownCommandMessage } from "./chat-commands.ts";
import type { HenryRuntime } from "../runtime.ts";
import type { ActivityEvent, ProviderEvent, ProviderName } from "../types.ts";
import { classifyIntentTier } from "../agent/intent.ts";
import { isLongResearchAsk } from "../orchestration/luna.ts";
import { reflexKind, renderReflex } from "../reflex.ts";
import { createSpokenFenceFilter, speakableSummary, speechChunks, stripSpokenBlock } from "../voice/speakable.ts";
import { SpeechCancelled, SpeechQueue, SpeechQueueFull } from "../voice/speech-queue.ts";
import {
  PRIVATE_SPOKEN_DONE, PRIVATE_SPOKEN_INPUT, PRIVATE_SPOKEN_WORKING, finalizeSpoken, readVoicePolicy, type VoicePolicy,
} from "../voice/policy.ts";
import { LocalVoiceService, VoiceError, voiceConfigFromEnv, type VoiceLanguage } from "../voice/index.ts";
import { VoiceTranscriptStore, readVoiceSettings, updateVoiceSettings } from "../voice/transcripts.ts";
import { isLookupRequest, isToolStart } from "../voice/intent.ts";
import { readSettings, updateSettings } from "../util/settings.ts";
import { researchWorkerLabel } from "../util/provider-label.ts";
import { VENDOR_CACHE_CONTROL, createPublicSurface, isPublicPath, isPublicRequest, matchPublicRoute, trustedPublicOrigins, type PublicSurface, type PublicSurfaceDeps } from "../public/surface.ts";
import { PublicLog } from "../public/log.ts";
import type { TunnelStatusEvent } from "../remote/tunnel.ts";
import { sendTelegram } from "../notify/telegram.ts";

const EVENTS_POLL_MS = 2000;

// Provider sessions are stateful. Two substantive sends in the same web
// conversation must never resume one CLI session concurrently; independent
// conversations, t0 ephemeral turns, and local reflexes stay concurrent. The
// chain is process-local because provider sessions are too.
const conversationRunChains = new Map<string, Promise<void>>();

function serializeConversationRun<T>(conversationId: string, operation: () => Promise<T>): Promise<T> {
  const previous = conversationRunChains.get(conversationId) ?? Promise.resolve();
  const run = previous.catch(() => undefined).then(operation);
  const settled = run.then(() => undefined, () => undefined);
  conversationRunChains.set(conversationId, settled);
  void settled.finally(() => {
    if (conversationRunChains.get(conversationId) === settled) conversationRunChains.delete(conversationId);
  });
  return run;
}

function sseWrite(response: http.ServerResponse, event: string, data: unknown): void {
  if (response.writableEnded) return;
  response.write(`event: ${event}\ndata: ${JSON.stringify(data)}\n\n`);
}

/**
 * Chat-turn stream handler shared by every /api/chat/send provider path. Forwards visible
 * reply text as `token` events from all three shapes a provider emits:
 *   - a top-level `text` (streamed deltas; test stubs and Luna's worker),
 *   - Claude stream-json: `stream_event` text_delta chunks (interactive runs use
 *     --include-partial-messages), or whole `assistant` messages' text blocks. With partial
 *     messages the CLI sends BOTH — the deltas, then the whole message repeating them — so a
 *     whole message is skipped when its text already streamed as deltas. Deltas are written
 *     verbatim (the client concatenates tokens), with a paragraph break between messages,
 *   - Codex JSONL: `item.completed` whose item is an `agent_message` (item.started/updated
 *     for the same item are never forwarded, or the text would double up).
 * Reasoning, commands, and tool calls/outputs are never forwarded.
 *
 * On a voice turn a ```spoken fence is cut out of the visible stream and emitted ONCE per
 * message as a `spoken` event (speech can start before the reply finishes). Whole messages
 * (Codex agent_message, Claude assistant message) each get a fresh fence filter because
 * commentary can precede the final answer; streamed deltas share one filter for the turn.
 * Every spoken string passes through `finalizeSpoken` (redaction, or private mode's neutral
 * line) before it is written.
 */
export function chatStreamHandler(
  write: (event: string, data: unknown) => void,
  voice: VoicePolicy | undefined,
): (event: ProviderEvent) => void {
  const emitSpoken = (text: string): void => {
    const spoken = voice ? finalizeSpoken(text, voice) : "";
    if (spoken) write("spoken", { text: spoken });
  };
  const deltaFilter = voice ? createSpokenFenceFilter(emitSpoken) : undefined;
  let messageCount = 0;
  const writeToken = (text: string): void => {
    if (text.trim()) write("token", { text: text.endsWith("\n") ? text : `${text}\n` });
  };
  const emitDelta = (raw: string): void => {
    writeToken(deltaFilter ? deltaFilter.push(raw) : raw);
  };
  const emitMessage = (raw: string): void => {
    const separator = messageCount > 0 ? "\n\n" : "";
    messageCount += 1;
    const visible = voice ? createSpokenFenceFilter(emitSpoken).push(raw) : raw;
    writeToken(`${separator}${visible}`);
  };
  // Claude deltas: set while a message's text is streaming, cleared by the whole message that
  // repeats it. `claudeStreamed` asks for a paragraph break before the next message's deltas.
  // Each Claude message gets its own fence filter (the filter only recognises a fence at the start
  // of its stream, and commentary can precede the final, fenced answer) — the same per-message rule
  // whole messages follow below.
  let deltasPending = false;
  let claudeStreamed = false;
  let breakBeforeNext = false;
  let claudeFilter = voice ? createSpokenFenceFilter(emitSpoken) : undefined;
  const emitClaudeDelta = (raw: string): void => {
    const visible = claudeFilter ? claudeFilter.push(raw) : raw;
    if (!visible) return;
    if (breakBeforeNext && visible.trim()) { write("token", { text: "\n\n" }); breakBeforeNext = false; }
    write("token", { text: visible });
  };
  return (event: ProviderEvent) => {
    const parsed = event.parsed as Record<string, unknown> | undefined;
    if (!parsed) return;
    if (typeof parsed.text === "string") { emitDelta(parsed.text); return; }
    if (parsed.type === "stream_event") {
      const inner = parsed.event as Record<string, unknown> | undefined;
      const delta = inner?.delta as Record<string, unknown> | undefined;
      if (inner?.type === "message_start") {
        if (claudeStreamed) breakBeforeNext = true;
        if (voice) claudeFilter = createSpokenFenceFilter(emitSpoken);
      }
      if (inner?.type === "content_block_delta" && delta?.type === "text_delta" && typeof delta.text === "string") {
        deltasPending = true;
        claudeStreamed = true;
        emitClaudeDelta(delta.text);
      }
      return;
    }
    if (parsed.type === "assistant") {
      const content = (parsed.message as Record<string, unknown> | undefined)?.content;
      if (!Array.isArray(content)) return;
      const hasText = content.some((block) => (block as Record<string, unknown> | null)?.type === "text");
      if (deltasPending && hasText) { deltasPending = false; return; }
      const text = content
        .filter((block): block is { type: string; text: string } => (block as Record<string, unknown> | null)?.type === "text" && typeof (block as Record<string, unknown>).text === "string")
        .map((block) => block.text)
        .join("");
      if (text) emitMessage(text);
      return;
    }
    if (parsed.type !== "item.completed") return;
    const item = parsed.item as Record<string, unknown> | undefined;
    if (item?.type !== "agent_message" || typeof item.text !== "string") return;
    emitMessage(item.text);
  };
}

// Lazily constructed and cached: constructing KnowledgeBase is cheap (the local
// embedding model is lazy-loaded on first `embed()` call, not on construction —
// see src/embeddings.ts), but `engine.stats()` runs several synchronous
// better-sqlite3 queries (COUNT/GROUP BY over the whole table) that measured
// ~300-400ms cold on a ~19k-row knowledge.db and ~1-2ms once the SQLite page
// cache is warm. better-sqlite3 is synchronous, so that first call blocks the
// whole Node event loop — starving every other in-flight request (including
// /api/status and the SSE handshake) for its duration. To keep /api/knowledge
// off the hot path we never do this work inline on a request: the first
// request kicks off construction+stats() in the background via setImmediate
// (so it runs after the current response is flushed) and replies
// {loading:true} immediately; once the background job finishes, the computed
// stats are cached and every subsequent request (including later polls of the
// same loading request) returns them instantly.
let knowledgeBaseCache: KnowledgeBase | null = null;
let knowledgeStatsCache: Record<string, unknown> | null = null;
let knowledgeStatsError: string | null = null;
let knowledgeInitStarted = false;

function startKnowledgeInit(runtime: HenryRuntime): void {
  if (knowledgeInitStarted) return;
  knowledgeInitStarted = true;
  setImmediate(() => {
    try {
      knowledgeBaseCache ||= new KnowledgeBase(runtime.config);
      knowledgeStatsCache = knowledgeBaseCache.stats();
      knowledgeStatsError = null;
    } catch (error) {
      knowledgeStatsError = error instanceof Error ? error.message : String(error);
    } finally {
      // Allow a later retry (e.g. db appeared after a failed access check).
      if (knowledgeStatsError) knowledgeInitStarted = false;
    }
  });
}

// Distillation progress (dashboard-design-v2.md §B3): knowledge/cards/.distilled.json
// lists already-distilled module keys; knowledge/raw/chunks.jsonl's distinct
// module_id values are the population that could be distilled (mirrors, read-only,
// the pending-set src/knowledge/ingest.ts#distillCards derives from — this file never
// writes to either path). chunks.jsonl runs ~12MB/5k lines, so — same reasoning as
// the knowledge-stats cache above — it is read once in the background via
// setImmediate and cached rather than inline on a request.
let distillationCache: { distilled: number; totalModules: number } | null = null;
let distillationError: string | null = null;
let distillationInitStarted = false;

function startDistillationInit(runtime: HenryRuntime): void {
  if (distillationInitStarted) return;
  distillationInitStarted = true;
  setImmediate(async () => {
    try {
      const cardsDir = path.join(runtime.config.knowledgeDir, "cards");
      const rawDir = path.join(runtime.config.knowledgeDir, "raw");
      const distilledRaw = await fs.readFile(path.join(cardsDir, ".distilled.json"), "utf8");
      const distilledIds: unknown = JSON.parse(distilledRaw);
      const distilled = Array.isArray(distilledIds) ? distilledIds.length : 0;
      const chunksRaw = await fs.readFile(path.join(rawDir, "chunks.jsonl"), "utf8");
      const modules = new Set<string>();
      const moduleIdPattern = /"module_id"\s*:\s*"([^"]*)"/;
      for (const line of chunksRaw.split("\n")) {
        const match = moduleIdPattern.exec(line);
        if (match?.[1]) modules.add(match[1]);
      }
      distillationCache = { distilled, totalModules: modules.size };
      distillationError = null;
    } catch (error) {
      distillationError = error instanceof Error ? error.message : String(error);
    } finally {
      if (distillationError) distillationInitStarted = false;
    }
  });
}

// The Memory Observatory is a ~2k-line designer-authored page. It is served
// from disk rather than embedded in page.ts's template literal: that literal
// already produced a page-killing escaping bug once, and a standalone .html
// keeps backticks/${...}/backslashes in the designer's markup harmless. Read
// once, then cached for the process lifetime (the file never changes at run
// time); a read failure is not cached, so a fixed file recovers on next hit.
const OBSERVATORY_HTML_PATH = fileURLToPath(new URL("./observatory.html", import.meta.url));
let observatoryHtmlCache: string | null = null;

async function observatoryHtml(): Promise<string> {
  observatoryHtmlCache ??= await fs.readFile(OBSERVATORY_HTML_PATH, "utf8");
  return observatoryHtmlCache;
}

const LOGS_HTML_PATH = fileURLToPath(new URL("./logs.html", import.meta.url));
let logsHtmlCache: string | null = null;
async function logsHtml(): Promise<string> {
  logsHtmlCache ??= await fs.readFile(LOGS_HTML_PATH, "utf8");
  return logsHtmlCache;
}

// The chat page ships as a standalone .html for the same escaping-safety reason
// as the observatory above.
const CHAT_HTML_PATH = fileURLToPath(new URL("./chat.html", import.meta.url));
let chatHtmlCache: string | null = null;

async function chatHtml(): Promise<string> {
  chatHtmlCache ??= await fs.readFile(CHAT_HTML_PATH, "utf8");
  return chatHtmlCache;
}

const KNOWLEDGE_ADMIN_HTML_PATH = fileURLToPath(new URL("./knowledge-admin.html", import.meta.url));
let knowledgeAdminHtmlCache: string | null = null;
async function knowledgeAdminHtml(): Promise<string> {
  knowledgeAdminHtmlCache ??= await fs.readFile(KNOWLEDGE_ADMIN_HTML_PATH, "utf8");
  return knowledgeAdminHtmlCache;
}

const LOGIN_HTML_PATH = fileURLToPath(new URL("./login.html", import.meta.url));
let loginHtmlCache: string | null = null;
async function loginHtml(): Promise<string> {
  loginHtmlCache ??= await fs.readFile(LOGIN_HTML_PATH, "utf8");
  return loginHtmlCache;
}

// Henry Talk: the hands-free voice page. Standalone .html for the same escaping-safety reason
// as chat.html; cached for the process lifetime.
const TALK_HTML_PATH = fileURLToPath(new URL("./talk.html", import.meta.url));
let talkHtmlCache: string | null = null;
async function talkHtml(): Promise<string> {
  talkHtmlCache ??= await fs.readFile(TALK_HTML_PATH, "utf8");
  return talkHtmlCache;
}

/**
 * Henry Talk's client-side speech-onset detector: Silero VAD via @ricky0123/vad-web, running on
 * onnxruntime-web. Served straight from node_modules under a FIXED allowlist of basenames, so
 * `GET /vendor/vad/<name>` can never traverse outside the two package dirs this map points at.
 * talk.html falls back to its energy VAD when any of this 404s or MicVAD fails to start.
 */
const VAD_WEB_DIST = fileURLToPath(new URL("../../node_modules/@ricky0123/vad-web/dist/", import.meta.url));
const ONNXRUNTIME_WEB_DIST = fileURLToPath(new URL("../../node_modules/onnxruntime-web/dist/", import.meta.url));
const JS = "application/javascript; charset=utf-8";
const MJS = "text/javascript; charset=utf-8";
const VENDOR_VAD_ASSETS: Record<string, { dir: string; contentType: string }> = {
  "bundle.min.js": { dir: VAD_WEB_DIST, contentType: JS },
  "vad.worklet.bundle.min.js": { dir: VAD_WEB_DIST, contentType: JS },
  "silero_vad_v5.onnx": { dir: VAD_WEB_DIST, contentType: "application/octet-stream" },
  "silero_vad_v6.onnx": { dir: VAD_WEB_DIST, contentType: "application/octet-stream" },
  "silero_vad_legacy.onnx": { dir: VAD_WEB_DIST, contentType: "application/octet-stream" },
  "ort-wasm-simd-threaded.mjs": { dir: ONNXRUNTIME_WEB_DIST, contentType: MJS },
  "ort-wasm-simd-threaded.wasm": { dir: ONNXRUNTIME_WEB_DIST, contentType: "application/wasm" },
  "ort-wasm-simd-threaded.asyncify.mjs": { dir: ONNXRUNTIME_WEB_DIST, contentType: MJS },
  "ort-wasm-simd-threaded.asyncify.wasm": { dir: ONNXRUNTIME_WEB_DIST, contentType: "application/wasm" },
  "ort-wasm-simd-threaded.jsep.mjs": { dir: ONNXRUNTIME_WEB_DIST, contentType: MJS },
  "ort-wasm-simd-threaded.jsep.wasm": { dir: ONNXRUNTIME_WEB_DIST, contentType: "application/wasm" },
  "ort-wasm-simd-threaded.jspi.mjs": { dir: ONNXRUNTIME_WEB_DIST, contentType: MJS },
  "ort-wasm-simd-threaded.jspi.wasm": { dir: ONNXRUNTIME_WEB_DIST, contentType: "application/wasm" },
};
const vendorVadCache = new Map<string, Buffer>();

export async function vendorVadAsset(name: string): Promise<{ bytes: Buffer; contentType: string } | null> {
  if (!Object.prototype.hasOwnProperty.call(VENDOR_VAD_ASSETS, name)) return null; // allowlist only
  const entry = VENDOR_VAD_ASSETS[name];
  const cached = vendorVadCache.get(name);
  if (cached) return { bytes: cached, contentType: entry.contentType };
  try {
    const bytes = await fs.readFile(path.join(entry.dir, name));
    vendorVadCache.set(name, bytes);
    return { bytes, contentType: entry.contentType };
  } catch {
    return null;
  }
}

/** Seconds of audio in a PCM WAV, for the transcript record; undefined when unreadable. */
function wavDurationSeconds(audio: Buffer): number | undefined {
  try {
    let offset = 12; let byteRate = 0; let dataLength = 0;
    while (offset + 8 <= audio.length) {
      const name = audio.toString("ascii", offset, offset + 4);
      const size = audio.readUInt32LE(offset + 4);
      if (name === "fmt " && size >= 16) byteRate = audio.readUInt32LE(offset + 16);
      if (name === "data") dataLength = Math.min(size, audio.length - offset - 8);
      offset += 8 + size + (size & 1);
    }
    return byteRate > 0 && dataLength > 0 ? Math.round((dataLength / byteRate) * 10) / 10 : undefined;
  } catch { return undefined; }
}

/** The local voice engine surface the dashboard uses; injectable so tests never need whisper/Kokoro. */
export type DashboardVoice = Pick<LocalVoiceService, "sttEnabled" | "ttsEnabled" | "transcribe" | "synthesize">;

/**
 * Mirrors the tunnel's transitions into the public request log, and records a `public.tunnel`
 * activity event when a connected link drops or comes back (with how long it was down). The
 * TunnelManager already journals every remote.* transition; this adds the visitor-facing view.
 * Returns the unsubscribe.
 */
function watchTunnelForLog(runtime: HenryRuntime, log: PublicLog): () => void {
  let tunnel: HenryRuntime["tunnel"];
  try { tunnel = runtime.tunnel; } catch { return () => undefined; }
  let wasActive = tunnel.active;
  let lostAt: number | undefined;
  const handler = ({ kind, status, reason: cause }: TunnelStatusEvent): void => {
    if (kind === "remote.started" && status.active) {
      const downMs = lostAt !== undefined ? Date.now() - lostAt : undefined;
      const connections = status.readyConnections !== undefined ? { connections: status.readyConnections } : {};
      log.event("tunnel", { event: downMs !== undefined ? "reconnected" : "connected", restarts: status.restarts, ...connections, ...(downMs !== undefined ? { downMs } : {}) });
      if (downMs !== undefined) void runtime.activity.record("public.tunnel", "Public link reconnected", { public: true, downMs, restarts: status.restarts, ...connections }).catch(() => undefined);
      lostAt = undefined;
    } else if (kind === "remote.failed") {
      // `reason` is the machine-readable cause (no-connections | metrics-unreachable |
      // wake-from-sleep | exited) when the tunnel gives one, else the error text; `detail` the text.
      const detail = (status.lastError ?? "unknown").slice(0, 200);
      const reason = cause ?? detail;
      log.event("tunnel", { event: wasActive ? "lost" : "failed", restarts: status.restarts, reason, ...(cause ? { detail } : {}) });
      if (wasActive) {
        lostAt = Date.now();
        void runtime.activity.record("public.tunnel", "Public link lost", { public: true, reason, ...(cause ? { detail } : {}), restarts: status.restarts }).catch(() => undefined);
      }
    } else if (kind === "remote.stopped") {
      log.event("tunnel", { event: "stopped" });
      lostAt = undefined;
    }
    wasActive = status.active;
  };
  tunnel.on("status", handler);
  return () => { tunnel.off("status", handler); };
}

export interface DashboardOptions {
  /** Defaults to `new LocalVoiceService(voiceConfigFromEnv())` (HENRY_* env, set by `henry start`). */
  voice?: DashboardVoice;
  /** Pre-synthesise the Talk phrases at startup when TTS is on. Default true. */
  warmVoicePrompts?: boolean;
  /** Test seams for the public face (runner, limits, clock). Production uses the runtime's own. */
  publicSurface?: Partial<Pick<PublicSurfaceDeps, "runner" | "mode" | "now" | "env" | "sweepIntervalMs" | "memory">>;
  /** Owner-only Telegram (visitor pings, remote-login notices). Defaults to src/notify/telegram.ts. */
  ownerSend?: (text: string) => Promise<boolean>;
  /** Receives the public face once built (tests drive its idle sweep directly). */
  onPublicSurface?: (surface: PublicSurface) => void;
  /** The public request log (`<dataDir>/logs/public.log`); tests pass one with a fixed key. */
  publicLog?: PublicLog;
}

/**
 * Routes an UNAUTHENTICATED tunnelled request may reach besides the public face's allowlist
 * (src/public/surface.ts PUBLIC_TUNNEL_ROUTES): the owner's login page, its POST, and logout.
 * Everything else through the tunnel needs a valid owner session (302 to /login for a page, 401 for
 * an API). tests/public-routes.test.ts walks every registered route against this.
 */
export const TUNNEL_LOGIN_ROUTES: readonly string[] = Object.freeze(["GET /login", "POST /login", "GET /logout"]);

/**
 * Origins allowed to read GET /api/health cross-site (e.g. the owner's portfolio "Henry is online"
 * pill), from HENRY_HEALTH_CORS_ORIGINS: a comma-separated list of exact https origins, no path.
 * Default empty: no cross-site reads until the owner opts in. Anything that is not a bare https
 * origin is dropped rather than silently normalised. Ported from Kelly.
 */
export function parseHealthCorsOrigins(value: string | undefined): Set<string> {
  const origins = new Set<string>();
  if (!value) return origins;
  for (const raw of value.split(",")) {
    const candidate = raw.trim();
    if (!candidate) continue;
    let parsed: URL;
    try { parsed = new URL(candidate); } catch { continue; }
    if (parsed.protocol !== "https:") continue;
    if (parsed.pathname !== "/" && parsed.pathname !== "") continue;
    if (parsed.search || parsed.hash || parsed.username || parsed.password) continue;
    origins.add(`${parsed.protocol}//${parsed.host}`);
  }
  return origins;
}

/**
 * GET /api/health, identical for the owner's loopback dashboard and the tunnel. Unauthenticated on
 * purpose. `remote.active` is the ONLY tunnel signal here (no URL, mode, error text, or connection
 * count), so `henry start --public` can poll it and the owner's portfolio can show an online pill.
 * It is cloudflared's real readiness (/ready reports connections), not merely "the process is
 * alive" (src/remote/tunnel.ts).
 */
function writeHealth(request: http.IncomingMessage, response: http.ServerResponse, runtime: HenryRuntime): void {
  let remoteActive = false;
  try { remoteActive = runtime.tunnel.status().active; } catch { /* fail closed: not active */ }
  const origin = request.headers.origin;
  if (typeof origin === "string" && parseHealthCorsOrigins(process.env.HENRY_HEALTH_CORS_ORIGINS).has(origin)) {
    response.setHeader("access-control-allow-origin", origin);
    response.setHeader("vary", "Origin");
  }
  json(response, 200, { ok: true, timestamp: new Date().toISOString(), remote: { active: remoteActive } });
}

/** Henry Talk's fixed phrases. Fillers play only after a `gathering` event (src/voice/intent.ts). */
export const TALK_PHRASES = Object.freeze({
  greeting: "Hey Luvish. I'm listening.",
  reprompt: "Still here. What do you need?",
  // Short, playful holding lines: never claim to be done, never promise a time, never imply
  // access to anything specific. No names or emojis (they also play on public pages).
  fillers: Object.freeze([
    "Rummaging through my brain. Politely.",
    "Summoning the answer. It's a little shy.",
    "Hold that thought, the hamsters are sprinting.",
    "Connecting the dots. There are a lot of dots.",
    "Doing the nerdy part now.",
    "Brewing an answer. Decaf, sadly.",
    "Consulting my notes. They're very organised. Mostly.",
    "Chasing that down. It runs fast.",
  ]),
});
type TalkPromptKind = "greeting" | "reprompt" | "filler";

function talkPromptText(kind: TalkPromptKind, variant = 0): string {
  if (kind === "greeting") return TALK_PHRASES.greeting;
  if (kind === "reprompt") return TALK_PHRASES.reprompt;
  const fillers = TALK_PHRASES.fillers;
  return fillers[((variant % fillers.length) + fillers.length) % fillers.length];
}

/** Kokoro voice/speed the way `henry start` and the worker both read it: HENRY_TTS_VOICE
 * (default am_michael, a male American voice) and HENRY_TTS_SPEED (default 1.0, clamped to
 * 0.7–1.3). Used for every language. The worker independently validates the voice name against
 * the model's own voice list and falls back there; this side only needs a stable cache key. */
export const DEFAULT_TTS_VOICE = "am_michael";
export const DEFAULT_TTS_SPEED = 1.0;
const TTS_SPEED_MIN = 0.7;
const TTS_SPEED_MAX = 1.3;

export function ttsVoiceFromEnv(env: NodeJS.ProcessEnv = process.env): { voice: string; speed: number } {
  const voice = (env.HENRY_TTS_VOICE || "").trim() || DEFAULT_TTS_VOICE;
  const parsed = Number.parseFloat(env.HENRY_TTS_SPEED || "");
  const speed = Number.isFinite(parsed) ? Math.min(TTS_SPEED_MAX, Math.max(TTS_SPEED_MIN, parsed)) : DEFAULT_TTS_SPEED;
  return { voice, speed };
}

/** The cache-key hash for a Talk prompt: sha256 of voice + speed + text, so a changed
 * HENRY_TTS_VOICE/HENRY_TTS_SPEED re-renders instead of replaying an old cached clip. */
export function ttsPromptCacheHash(text: string, env: NodeJS.ProcessEnv = process.env): string {
  const { voice, speed } = ttsVoiceFromEnv(env);
  return crypto.createHash("sha256").update(`${voice}\u0000${speed}\u0000${text}`, "utf8").digest("hex");
}

/**
 * The Talk phrases are fixed, so each is synthesised once and cached in memory and on disk
 * under `<dataDir>/voice/cache/<sha256 of voice+speed+text>.wav` (0600), making the first
 * greeting after a restart instant. Memory is keyed by dataDir + voice + speed + text so two
 * dashboards, or a changed voice, never share a cache entry.
 */
const ttsPromptCache = new Map<string, Buffer>();
/** Pieces of one owner speak request kept queued ahead of the piece being written. */
const OWNER_SPEAK_LOOKAHEAD = 4;

async function synthesizeCachedPrompt(voice: Pick<DashboardVoice, "synthesize">, dataDir: string, text: string): Promise<Buffer> {
  const { voice: ttsVoice, speed: ttsSpeed } = ttsVoiceFromEnv();
  const key = `${dataDir}\u0000${ttsVoice}\u0000${ttsSpeed}\u0000${text}`;
  const cached = ttsPromptCache.get(key);
  if (cached) return cached;
  const hash = ttsPromptCacheHash(text);
  const cacheDir = path.join(dataDir, "voice", "cache");
  const cachePath = path.join(cacheDir, `${hash}.wav`);
  try {
    const onDisk = await fs.readFile(cachePath);
    ttsPromptCache.set(key, onDisk);
    return onDisk;
  } catch { /* not cached on disk yet */ }
  const audio = await voice.synthesize(text, { language: "en" });
  ttsPromptCache.set(key, audio);
  try {
    await fs.mkdir(cacheDir, { recursive: true, mode: 0o700 });
    await fs.writeFile(cachePath, audio, { mode: 0o600 });
  } catch { /* best effort: an unwritable cache dir still serves from memory */ }
  return audio;
}

/**
 * Whisper's --prompt vocabulary hint: the proper nouns Henry hears most, so "Codex" is not
 * transcribed as "code X". Private project names belong in HENRY_VOICE_VOCABULARY
 * (comma-separated, local .env), never in this file.
 */
const VOICE_VOCABULARY = ["Henry", "Luvish", "Kelly", "Codex", "Claude", "Engram", "Luna", "Kokoro", "Whisper", "Telegram", "Gmail", "GitHub", "LinkedIn", "standup", "approvals", "dashboard"];

export function voiceVocabularyPrompt(env: NodeJS.ProcessEnv = process.env): string {
  const extra = (env.HENRY_VOICE_VOCABULARY || "").split(",").map((term) => term.trim()).filter(Boolean);
  const terms = [...new Set([...VOICE_VOCABULARY, ...extra])];
  return `Luvish talking to Henry. Names: ${terms.join(", ")}.`;
}

const VOICE_ON = ["1", "true", "on", "yes", "0", "false", "off", "no"];
function envForces(value: string | undefined): boolean {
  return Boolean(value && VOICE_ON.includes(value.trim().toLowerCase()));
}

/**
 * The text actually synthesised by POST /api/voice/speak. Private mode never speaks content: the
 * three neutral status lines pass through unchanged, anything else becomes one of them. With
 * private mode off, the text is redacted (emails, phones, OTPs, keys) before synthesis.
 */
export function speakableForRoute(text: string, policy: Pick<VoicePolicy, "privateMode">): string {
  if (policy.privateMode) {
    const neutral = [PRIVATE_SPOKEN_DONE, PRIVATE_SPOKEN_INPUT, PRIVATE_SPOKEN_WORKING].find((line) => line === text.trim());
    return neutral ?? finalizeSpoken(text, policy);
  }
  return finalizeSpoken(text, policy);
}

/**
 * Web chat state (chat v2).
 *
 * The single implicit thread became a real, multi-conversation store — see
 * src/dashboard/conversations.ts, which owns `data/chats/` end to end (index.json plus
 * one JSON file per conversation) and adopts the pre-existing `web-chat.json` transcript
 * in place on first read, so nothing already on disk is orphaned. Every read/append/clear
 * below goes through that one store, so there is still exactly one writer per file and the
 * append serialization + clear-generation guard that the single transcript had are kept.
 *
 * Cached per dataDir, not merely cached: a test (or a re-pointed HENRY_DATA_DIR) must get a
 * store for ITS directory rather than keep writing to the previous one.
 */
let conversationStoreCache: { dataDir: string; store: ConversationStore } | null = null;

function conversations(runtime: HenryRuntime): ConversationStore {
  if (conversationStoreCache?.dataDir !== runtime.config.dataDir) {
    conversationStoreCache = { dataDir: runtime.config.dataDir, store: new ConversationStore(runtime.config.dataDir) };
  }
  return conversationStoreCache.store;
}

/** Max images per turn — a bound on both the prompt and the upload surface. */
const MAX_ATTACHMENTS_PER_TURN = 6;

/**
 * Attachment retention (owner's decision: 30 days). Cheap schedule — once on dashboard
 * startup, then daily on an unref'd timer so it never holds the process open. Failures are
 * swallowed: a purge that cannot run must not take the dashboard down with it.
 */
const ATTACHMENT_PURGE_INTERVAL_MS = 24 * 60 * 60 * 1000;

function scheduleAttachmentPurge(runtime: HenryRuntime): NodeJS.Timeout {
  const sweep = (): void => { void purgeAttachments(runtime.config.dataDir).catch(() => undefined); };
  setImmediate(sweep);
  const timer = setInterval(sweep, ATTACHMENT_PURGE_INTERVAL_MS);
  timer.unref?.();
  return timer;
}

/** Attachment ids the caller claims, reduced to the ones that actually exist on disk. */
async function resolveAttachments(runtime: HenryRuntime, raw: unknown): Promise<{ refs: ChatAttachmentRef[]; paths: string[] }> {
  const refs: ChatAttachmentRef[] = [];
  const paths: string[] = [];
  if (!Array.isArray(raw)) return { refs, paths };
  for (const item of raw.slice(0, MAX_ATTACHMENTS_PER_TURN)) {
    const id = typeof item === "string" ? item : typeof (item as { id?: unknown })?.id === "string" ? String((item as { id: string }).id) : "";
    const target = id ? attachmentPath(runtime.config.dataDir, id) : undefined;
    if (!target) continue;
    try { await fs.access(target); } catch { continue; }
    const extension = path.extname(id).slice(1);
    const mime = Object.keys(ALLOWED_IMAGE_TYPES).find((type) => ALLOWED_IMAGE_TYPES[type] === extension) || "image/png";
    const name = typeof (item as { name?: unknown })?.name === "string" ? sanitizeFileName(String((item as { name: string }).name)) : id;
    refs.push({ id, name, mime });
    paths.push(target);
  }
  return { refs, paths };
}

// The holographic memory display is hand-rolled 3D canvas code. Same reasoning
// as the observatory above: it ships as a plain .js asset instead of living
// inside page.ts's template literal, where backticks/${...}/backslashes would
// be a live escaping hazard. Cached for the process lifetime; failures are not
// cached so a fixed file recovers on the next request.
const HOLO_JS_PATH = fileURLToPath(new URL("./holo.js", import.meta.url));
let holoJsCache: string | null = null;

async function holoJs(): Promise<string> {
  holoJsCache ??= await fs.readFile(HOLO_JS_PATH, "utf8");
  return holoJsCache;
}

// The ONE constellation renderer. Both memory graphs — the dashboard card
// (holo.js) and the observatory — mount this same module, so they are
// physically incapable of drifting apart. Shipped as a plain .js asset for the
// same escaping reasons as holo.js above.
const CONSTELLATION_JS_PATH = fileURLToPath(new URL("./constellation.js", import.meta.url));
let constellationJsCache: string | null = null;

async function constellationJs(): Promise<string> {
  constellationJsCache ??= await fs.readFile(CONSTELLATION_JS_PATH, "utf8");
  return constellationJsCache;
}

// GET /api/engram/metrics wraps src/metrics/recall-metrics.ts#summarizeRecallMetrics —
// a module owned elsewhere (dashboard-design-v2.md §C). The field list is declared
// locally (the exact contract, nothing beyond it) rather than imported, and the
// module is loaded through a non-literal specifier so tsc never has to resolve it
// statically: this endpoint verifies and fails soft to {available:false} whether
// or not src/metrics/** has landed yet (module-doctrine.md rule 6).
interface EngramMetricsSummary {
  totalAttempts: number | null;
  engineFailures: number | null;
  healthyAttempts: number | null;
  recallCoverage: number | null;
  zeroResultRate: number | null;
  avgReturned: number | null;
  failureRate: number | null;
  p50LatencyMs: number | null;
  p95LatencyMs: number | null;
  byStore: unknown;
  indexFreshness: unknown;
  windowDays: number | null;
}

const RECALL_METRICS_MODULE_SPECIFIER = "../metrics/recall-metrics.ts";

async function engramMetricsSummary(runtime: HenryRuntime): Promise<{ available: boolean } & Partial<EngramMetricsSummary>> {
  try {
    const mod = (await import(RECALL_METRICS_MODULE_SPECIFIER)) as {
      summarizeRecallMetrics?: (config: HenryRuntime["config"], windowDays?: number) => Promise<EngramMetricsSummary>;
    };
    if (typeof mod.summarizeRecallMetrics !== "function") return { available: false };
    const summary = await mod.summarizeRecallMetrics(runtime.config);
    return { available: true, ...summary };
  } catch {
    return { available: false };
  }
}

// GET /api/engram/traces is the used-vs-dropped half of the same module: one record per
// context injection, each carrying per-memory rows (id, score, why, source, outcome). Loaded
// through the same non-literal specifier and failing soft to {available:false} for the same
// reason as the metrics route above (module-doctrine.md rule 6). The trace store holds no raw
// query text and no memory content by construction, so this route has nothing to redact.
interface EngramTraceMemory {
  id: string; score: number; why: string; source: string | null;
  outcome: "used" | "below-threshold" | "truncated"; clipped?: boolean;
}
interface EngramTrace {
  ts: string; store: string; queryHash: string; k: number; minScore: number;
  charBudget: number; perMemoryChars: number; latencyMs: number;
  returned: number; used: number; charsUsed: number; memories: EngramTraceMemory[];
}

async function engramTraces(runtime: HenryRuntime, limit: number): Promise<{ available: boolean; traces?: EngramTrace[] }> {
  try {
    const mod = (await import(RECALL_METRICS_MODULE_SPECIFIER)) as {
      readRecallTraces?: (config: HenryRuntime["config"], limit?: number) => Promise<EngramTrace[]>;
    };
    if (typeof mod.readRecallTraces !== "function") return { available: false };
    return { available: true, traces: await mod.readRecallTraces(runtime.config, limit) };
  } catch {
    return { available: false };
  }
}

const AUTH_ALERT_WINDOW_MS = 10 * 60 * 1000;

/** Most recent provider auth failure in `events` (newest-first, per ActivityLog#list), or null. Powers §B1's re-login banner. */
function scanAuthAlert(events: ActivityEvent[]): { provider: ProviderName; at: string } | null {
  const cutoff = Date.now() - AUTH_ALERT_WINDOW_MS;
  for (const event of events) {
    if (event.kind !== "run.failed" || !event.provider) continue;
    if (event.metadata?.authFailure !== true) continue;
    const at = new Date(event.timestamp).getTime();
    if (!Number.isFinite(at) || at < cutoff) continue;
    return { provider: event.provider, at: event.timestamp };
  }
  return null;
}

const RELOGIN_COMMANDS: Record<ProviderName, string> = { codex: "codex login", claude: "claude" };

/**
 * Opens Terminal pre-typed with the provider's login command (§B1). Args are
 * passed as an array (spawn, not a shell string) and the AppleScript string
 * literal is built via JSON.stringify — same quoting idiom as the existing
 * osascript call in src/reminders/service.ts.
 */
function relogin(provider: ProviderName): Promise<void> {
  const command = RELOGIN_COMMANDS[provider];
  const script = `tell application "Terminal" to do script ${JSON.stringify(command)}\ntell application "Terminal" to activate`;
  return new Promise((resolve, reject) => {
    const child = spawn("osascript", ["-e", script], { stdio: "ignore" });
    child.once("error", reject);
    child.once("close", (code) => (code === 0 ? resolve() : reject(new Error(`osascript exited ${code}`))));
  });
}

function json(response: http.ServerResponse, status: number, value: unknown): void {
  response.writeHead(status, { "content-type": "application/json; charset=utf-8", "cache-control": "no-store" });
  response.end(JSON.stringify(value));
}

async function rawBody(request: http.IncomingMessage): Promise<string> {
  const chunks: Buffer[] = [];
  let total = 0;
  for await (const chunk of request) {
    const piece = Buffer.isBuffer(chunk) ? chunk : Buffer.from(chunk);
    total += piece.length;
    if (total > 256_000) throw new Error("request body too large");
    chunks.push(piece);
  }
  // Decode ONCE after concat (audit L2): stringifying each chunk separately mangles
  // any multi-byte character that straddles a chunk boundary into U+FFFD.
  return Buffer.concat(chunks).toString("utf8");
}

async function body(request: http.IncomingMessage): Promise<Record<string, unknown>> {
  const raw = await rawBody(request);
  try { return JSON.parse(raw || "{}") as Record<string, unknown>; } catch { throw new Error("Invalid JSON body"); }
}

/**
 * Raw bytes for a binary upload (chat image attachments). Separate from rawBody because
 * that helper decodes UTF-8 and caps at 256KB — an image is neither text nor small. The
 * cap is enforced while streaming, so an oversized upload is refused without ever being
 * fully buffered.
 */
async function binaryBody(request: http.IncomingMessage, limit: number): Promise<Buffer> {
  const chunks: Buffer[] = [];
  let total = 0;
  for await (const chunk of request) {
    const piece = Buffer.isBuffer(chunk) ? chunk : Buffer.from(chunk);
    total += piece.length;
    if (total > limit) throw new Error(`Image is too large (max ${Math.round(limit / (1024 * 1024))}MB).`);
    chunks.push(piece);
  }
  return Buffer.concat(chunks);
}

/** POST /login is a plain browser form submit, so its body is urlencoded rather than JSON. */
async function formBody(request: http.IncomingMessage): Promise<URLSearchParams> {
  return new URLSearchParams(await rawBody(request));
}

function redirect(response: http.ServerResponse, location: string, headers: http.OutgoingHttpHeaders = {}): void {
  response.writeHead(302, { location, "cache-control": "no-store", ...headers });
  response.end();
}

/** A browser navigation (send it to the login page) vs. an API/fetch call (answer with JSON). */
function wantsHtml(request: http.IncomingMessage): boolean {
  return (request.headers.accept || "").includes("text/html");
}

/**
 * CSRF gate for every route below its call site. A LOCAL request keeps the long-standing rule: a
 * loopback Origin, or none. A TUNNELLED request (the owner signed in through the public link) must
 * carry an Origin that EXACTLY equals a trusted public origin (HENRY_PUBLIC_ORIGIN,
 * https://<HENRY_PUBLIC_HOST>, or the tunnel's reported URL): no suffix or wildcard match, and no
 * missing Origin on anything but a GET/HEAD. Public origins are never trusted for local requests.
 */
function localOrigin(request: http.IncomingMessage, tunnelled = false, tunnelUrl?: string): boolean {
  const origin = request.headers.origin;
  if (!tunnelled) return !origin || /^https?:\/\/(127\.0\.0\.1|localhost|\[::1\])(:\d+)?$/.test(origin);
  if (!origin) return request.method === "GET" || request.method === "HEAD";
  return trustedPublicOrigins(tunnelUrl).includes(origin);
}

function loopback(host: string): boolean { return host === "127.0.0.1" || host === "localhost" || host === "::1" || host === "[::1]"; }

/** The socket's peer, not the configured bind host — this is what decides the local-admin bypass. */
function remoteIsLoopback(request: http.IncomingMessage): boolean {
  const address = request.socket.remoteAddress || "";
  const bare = address.startsWith("::ffff:") ? address.slice("::ffff:".length) : address;
  return bare === "::1" || /^127\./.test(bare);
}

/**
 * SHA-256(candidate) vs SHA-256(expected), compared via crypto.timingSafeEqual. Hashing
 * both sides first (rather than comparing the raw strings) means the two buffers handed to
 * timingSafeEqual are ALWAYS the same 32-byte length regardless of what the caller sent —
 * timingSafeEqual throws on a length mismatch, and a raw `===`/manual compare bails out at
 * the first differing byte, either of which would let an attacker learn something about the
 * secret's length or content from response timing. Hashing first closes both leaks.
 */
function secretEquals(candidate: string, expected: string): boolean {
  const a = crypto.createHash("sha256").update(candidate).digest();
  const b = crypto.createHash("sha256").update(expected).digest();
  return crypto.timingSafeEqual(a, b);
}

/**
 * The pre-session dashboard credential (old `authorized()`): the startup token
 * presented as `Authorization: Bearer` or `x-henry-token`. This path maps to admin,
 * but it no longer waves every loopback request through — the bypass below owns that
 * decision now, so turning the bypass off actually closes it.
 */
function tokenAdmin(request: http.IncomingMessage, runtime: HenryRuntime): boolean {
  const token = runtime.config.dashboardToken;
  if (!token) return false;
  if (!loopback(runtime.config.host) && !runtime.config.allowRemoteDashboard) return false;
  const authorization = request.headers.authorization || "";
  const headerToken = request.headers["x-henry-token"];
  return secretEquals(authorization, `Bearer ${token}`)
    || (typeof headerToken === "string" && secretEquals(headerToken, token));
}

const SYNTHETIC_ADMIN: SessionUser = { userId: "local", username: "luvish", role: "admin" };

/**
 * settings `dashboard.auth.localAdminBypass` (default TRUE) — read straight off
 * disk per request with a {} fallback: no settings util (another module owns that
 * file) and no cache, so flipping the setting takes effect immediately.
 * Both the nested shape and the flat dotted key are honoured, since data/settings.json
 * is a flat record today and the settings util may nest it tomorrow.
 */
async function localAdminBypassEnabled(runtime: HenryRuntime): Promise<boolean> {
  let settings: Record<string, unknown> = {};
  try { settings = JSON.parse(await fs.readFile(runtime.config.settingsPath, "utf8")) as Record<string, unknown>; } catch { /* no settings file: default applies */ }
  const flat = settings["dashboard.auth.localAdminBypass"];
  if (typeof flat === "boolean") return flat;
  const dashboard = settings.dashboard as Record<string, unknown> | undefined;
  const auth = dashboard?.auth as Record<string, unknown> | undefined;
  return auth?.localAdminBypass !== false;
}

/**
 * Who is calling, in priority order: a valid `henry_sess` cookie, else the remote
 * token header (admin), else the local-admin bypass (Luvish on this machine),
 * else nobody. A stale cookie never costs Luvish his access — it just falls
 * through to the bypass.
 */
async function sessionUserFor(request: http.IncomingMessage, runtime: HenryRuntime): Promise<SessionUser | undefined> {
  const session = readSession(request.headers.cookie);
  if (session) return session;
  if (tokenAdmin(request, runtime)) return SYNTHETIC_ADMIN;
  if (remoteIsLoopback(request) && await localAdminBypassEnabled(runtime)) return SYNTHETIC_ADMIN;
  return undefined;
}

function escapeHtml(value: string): string {
  return value.replace(/&/g, "&amp;").replace(/</g, "&lt;").replace(/>/g, "&gt;").replace(/"/g, "&quot;");
}

/**
 * A logged-in browser hitting a page gated to roles it doesn't have (wave 2 hardening: a
 * bare redirect to /login was confusing UX for someone who IS authenticated — they'd just
 * see the login form again with no explanation of what went wrong). This renders a small
 * inline page instead, naming who they're signed in as and what the page needs, with a
 * one-click way to switch accounts. Only ever reached for a GET + Accept: text/html request
 * from a user who HAS a session but the wrong role — an anonymous/forged-cookie request
 * still gets the plain /login redirect, and every JSON caller still gets the unchanged
 * 401/403 body.
 */
function wrongRolePage(response: http.ServerResponse, user: SessionUser, roles: Role[]): void {
  const html = `<!doctype html><html><head><meta charset="utf-8"><title>Henry</title></head>`
    + `<body style="font-family: system-ui, sans-serif; max-width: 32rem; margin: 4rem auto; padding: 0 1rem; line-height: 1.5;">`
    + `<p>Signed in as ${escapeHtml(user.username)} (${escapeHtml(user.role)}) — this page needs ${escapeHtml(roles.join(" or "))}. `
    + `<a href="/logout">Switch account</a></p></body></html>`;
  response.writeHead(403, { "content-type": "text/html; charset=utf-8", "cache-control": "no-store" });
  response.end(html);
}

/**
 * Per-route role gate. It must fail exactly the same way the top-level admin gate does:
 * 302 to /login for a logged-out browser navigation, 401/403 JSON for everyone else. A
 * logged-in browser with the WRONG role gets the inline wrongRolePage instead of the login
 * redirect — the JSON shape for both cases is byte-for-byte what it always was. Narrows
 * `user` on success so callers don't need a non-null assertion afterwards.
 */
function roleGate(user: SessionUser | undefined, roles: Role[], request: http.IncomingMessage, response: http.ServerResponse): user is SessionUser {
  if (requireRole(user, ...roles)) return true;
  if (request.method === "GET" && wantsHtml(request)) {
    if (user) { wrongRolePage(response, user, roles); return false; }
    redirect(response, "/login");
    return false;
  }
  json(response, user ? 403 : 401, { error: user ? `requires role: ${roles.join(" or ")}` : "dashboard authentication required" });
  return false;
}

export function startDashboard(runtime: HenryRuntime, options: DashboardOptions = {}): http.Server {
  if (!loopback(runtime.config.host) && (!runtime.config.allowRemoteDashboard || !runtime.config.dashboardToken)) {
    throw new Error("Remote dashboard is disabled; bind HENRY_HOST to loopback or configure HENRY_ALLOW_REMOTE_DASHBOARD=true with HENRY_DASHBOARD_TOKEN");
  }
  // Local voice (Henry Talk). `henry start` resolves the HENRY_* voice env; with STT/TTS absent
  // the service simply reports disabled and every /api/voice route says so cleanly.
  const voice: DashboardVoice = options.voice ?? new LocalVoiceService(voiceConfigFromEnv());
  let sttBusy = false;
  // THE SPEECH QUEUE (src/voice/speech-queue.ts): every synthesis in this process (owner Talk, the
  // fixed Talk phrases, public visitors) runs through it, one at a time, FIFO per requester and
  // round-robin across them. A request that arrives while another is synthesising waits its turn
  // instead of being refused, so the Talk pages can ask for the next sentence while one plays.
  const speech = new SpeechQueue((text, synthesisOptions) => voice.synthesize(text, synthesisOptions as { language?: VoiceLanguage }));
  const promptVoice: Pick<DashboardVoice, "synthesize"> = { synthesize: (text, synthesisOptions) => speech.run("prompt", text, synthesisOptions) };
  // Opened on first use, so a dashboard that never hears a word never creates the voice DB.
  let transcriptStore: VoiceTranscriptStore | undefined;
  const transcripts = (): VoiceTranscriptStore => {
    transcriptStore ??= new VoiceTranscriptStore(runtime.config.dataDir, runtime.config.settingsPath);
    return transcriptStore;
  };
  const voiceSettingsPayload = (): Record<string, unknown> => {
    const persisted = readSettings(runtime.config.settingsPath).voice as Record<string, unknown> | undefined;
    return {
      settings: { ...readVoiceSettings(runtime.config.settingsPath), allowWrites: persisted?.allowWrites === true },
      effective: readVoicePolicy(runtime.config.settingsPath),
      forced: { privateMode: envForces(process.env.HENRY_VOICE_PRIVATE), allowWrites: envForces(process.env.HENRY_VOICE_ALLOW_WRITES) },
      stats: transcripts().stats(),
    };
  };
  // The Talk phrases are fixed; synthesise them once at startup (fire-and-forget) so the first
  // greeting of the day does not pay TTS latency. A failure here is not an error: the first
  // real request tries, and reports, its own synthesis.
  if (options.warmVoicePrompts !== false && voice.ttsEnabled()) {
    const phrases: Array<[TalkPromptKind, number]> = [["greeting", 0], ["reprompt", 0], ...TALK_PHRASES.fillers.map((_, i): [TalkPromptKind, number] => ["filler", i])];
    for (const [kind, variant] of phrases) {
      void synthesizeCachedPrompt(promptVoice, runtime.config.dataDir, talkPromptText(kind, variant)).catch(() => undefined);
    }
  }
  // WRITABLE voice turns (voice.allowWrites on) in flight in THIS process. While > 0, approval
  // routes and the typed approval grammar refuse: that turn's own shell could otherwise reach
  // them over loopback. Read-only voice turns (the default) run in a sandbox with no network
  // and no writes, so they never block the owner's own dashboard approvals.
  let activeWritableVoiceTurns = 0;
  const ownerSend = options.ownerSend ?? ((text: string) => sendTelegram(runtime.config, text));
  const loginAlerts = new RemoteLoginAlerts(ownerSend);
  const tunnelUrl = (): string | undefined => { try { return runtime.tunnel.status().url; } catch { return undefined; } };
  // THE PUBLIC REQUEST LOG (src/public/log.ts): every tunnelled request and every local /public/*
  // preview gets one JSON line in <dataDir>/logs/public.log, plus the tunnel's transitions, so a
  // "the site went down" report can be diagnosed afterwards. No message text, audio, IPs or cookies.
  const publicLog = options.publicLog ?? new PublicLog(runtime.config.dataDir);
  const tunnelWatch = watchTunnelForLog(runtime, publicLog);
  // HENRY'S PUBLIC FACE (src/public/surface.ts): all an unauthenticated tunnel visitor can reach.
  const publicSurface = createPublicSurface({
    config: runtime.config,
    activity: runtime.activity,
    memory: options.publicSurface?.memory ?? runtime.memory,
    runner: options.publicSurface?.runner ?? runtime.agent.providerRunner,
    voice,
    speech,
    synthesizeCached: (text) => synthesizeCachedPrompt(promptVoice, runtime.config.dataDir, text),
    fillers: TALK_PHRASES.fillers,
    vendorAsset: vendorVadAsset,
    health: (request, response) => writeHealth(request, response, runtime),
    tunnelUrl,
    ownerAccess: () => (!remoteAdminEnabled() ? "off" : ownerAccountExists() ? "ready" : "not-set-up"),
    send: ownerSend,
    log: publicLog,
    ...(options.publicSurface?.mode ? { mode: options.publicSurface.mode } : {}),
    ...(options.publicSurface?.now ? { now: options.publicSurface.now } : {}),
    ...(options.publicSurface?.env ? { env: options.publicSurface.env } : {}),
    ...(options.publicSurface?.sweepIntervalMs !== undefined ? { sweepIntervalMs: options.publicSurface.sweepIntervalMs } : {}),
  });
  options.onPublicSurface?.(publicSurface);
  const server = http.createServer(async (request, response) => {
    try {
      if (!loopback(runtime.config.host) && !runtime.config.allowRemoteDashboard) throw new Error("Remote dashboard is disabled; bind HENRY_HOST to loopback or explicitly enable a token-protected remote dashboard");
      const url = new URL(request.url || "/", `http://${runtime.config.host}:${runtime.config.port}`);
      // THE TUNNEL GATE, before auth and before any dashboard route. A request that may come from
      // the public internet (any Cloudflare/proxy header, a non-loopback Host, or a non-loopback
      // peer) never gets the local-admin bypass or the token path. Without an owner session it
      // reaches only the public face's allowlist (landing, chat, talk, their APIs, /api/health)
      // and the owner's login/logout; anything else is 302 /login (pages) or 401 (APIs). With a
      // valid owner session (and HENRY_REMOTE_ADMIN not off) it falls through to the full
      // dashboard below, under the exact-origin CSRF rule in localOrigin().
      const tunnelled = isPublicRequest(request, { allowRemoteDashboard: runtime.config.allowRemoteDashboard });
      if (tunnelled || isPublicPath(url.pathname)) publicLog.track(request, response, url, tunnelled);
      const route = url.pathname.replace(/\/$/, "") || "/";
      let tunnelOwner: SessionUser | undefined;
      if (tunnelled) {
        // Only the `owner` account (`henry admin password`) is ever honoured through the link.
        const session = remoteAdminEnabled() ? readSession(request.headers.cookie) : undefined;
        tunnelOwner = session?.username === OWNER_USERNAME ? session : undefined;
        if (tunnelOwner) publicLog.annotate(response, { owner: true });
        const loginRoute = TUNNEL_LOGIN_ROUTES.includes(`${request.method} ${route}`);
        if (!tunnelOwner && !loginRoute) {
          if (matchPublicRoute(request.method, url.pathname)) { await publicSurface.handle(request, response, url, true); return; }
          if (request.method === "GET" && wantsHtml(request)) { redirect(response, "/login"); return; }
          json(response, 401, { error: "authentication required" });
          return;
        }
        if (tunnelOwner && isPublicPath(url.pathname)) { await publicSurface.handle(request, response, url, true); return; }
      } else if (isPublicPath(url.pathname)) {
        if (await publicSurface.handle(request, response, url, false)) return;
      }
      // Auth gate. /login and /api/health are reachable logged-out, and /logout only
      // ever destroys the caller's own session. Everything else below — every personal
      // route Luvish had — is admin-only; the local-admin bypass inside sessionUserFor
      // is what keeps his localhost experience exactly as it was. A tunnelled request's
      // user is its owner session and nothing else.
      const publicPath = route === "/login" || route === "/logout" || route === "/api/health";
      const user = tunnelled ? tunnelOwner : await sessionUserFor(request, runtime);
      if (!publicPath && !requireRole(user, "admin")) {
        if (request.method === "GET" && wantsHtml(request)) {
          if (user) { wrongRolePage(response, user, ["admin"]); return; }
          redirect(response, "/login");
          return;
        }
        json(response, user ? 403 : 401, { error: user ? "admin access required" : "dashboard authentication required" });
        return;
      }
      if (request.method === "GET" && route === "/login") {
        if (tunnelled) {
          // Already signed in: straight to the dashboard. Kill switch or no owner password yet:
          // the page says so (the reason rides the query string; the page is static).
          if (tunnelOwner) { redirect(response, "/"); return; }
          const blocked = !remoteAdminEnabled() ? "off" : !ownerAccountExists() ? "setup" : undefined;
          if (blocked && url.searchParams.get("error") !== blocked) { redirect(response, `/login?error=${blocked}`); return; }
        }
        response.writeHead(200, {
          "content-type": "text/html; charset=utf-8", "cache-control": "no-store",
          ...(tunnelled ? { "x-frame-options": "DENY", "content-security-policy": "default-src 'none'; style-src 'unsafe-inline'; script-src 'unsafe-inline'; form-action 'self'; frame-ancestors 'none'; base-uri 'none'", "referrer-policy": "no-referrer" } : {}),
        });
        response.end(await loginHtml());
        return;
      }
      if (request.method === "GET" && route === "/logout") {
        endSession(request.headers.cookie);
        redirect(response, tunnelled ? "/" : "/login", { "set-cookie": clearedSessionCookie({ secure: tunnelled }) });
        return;
      }
      if (request.method === "GET" && (url.pathname === "/" || url.pathname === "/index.html")) {
        response.writeHead(200, { "content-type": "text/html; charset=utf-8" }); response.end(DASHBOARD_HTML); return;
      }
      if (request.method === "GET" && (url.pathname === "/memory" || url.pathname === "/memory/")) {
        response.writeHead(200, { "content-type": "text/html; charset=utf-8", "cache-control": "no-store" });
        response.end(await observatoryHtml());
        return;
      }
      if (request.method === "GET" && (url.pathname === "/logs" || url.pathname === "/logs/")) {
        response.writeHead(200, { "content-type": "text/html; charset=utf-8", "cache-control": "no-store" });
        response.end(await logsHtml());
        return;
      }
      if (request.method === "GET" && url.pathname === "/api/logs") {
        // The activity journal IS the log of record — every run, memory op, workflow,
        // approval, and failure already lands there. Newest first, capped.
        const limit = Math.min(2000, Math.max(20, Number(url.searchParams.get("limit")) || 500));
        json(response, 200, { events: await runtime.activity.list(limit) });
        return;
      }
      if (request.method === "GET" && (url.pathname === "/chat" || url.pathname === "/chat/")) {
        response.writeHead(200, { "content-type": "text/html; charset=utf-8", "cache-control": "no-store" });
        response.end(await chatHtml());
        return;
      }
      if (request.method === "GET" && route === "/talk") {
        response.writeHead(200, { "content-type": "text/html; charset=utf-8", "cache-control": "no-store", "x-content-type-options": "nosniff" });
        response.end(await talkHtml());
        return;
      }
      const vendorVadRoute = url.pathname.match(/^\/vendor\/vad\/([^/]+)$/);
      if (request.method === "GET" && vendorVadRoute) {
        let name = "";
        try { name = decodeURIComponent(vendorVadRoute[1]); } catch { /* malformed escape: not on the allowlist */ }
        const asset = name ? await vendorVadAsset(name) : null;
        if (!asset) { json(response, 404, { error: "asset not found" }); return; }
        response.writeHead(200, { "content-type": asset.contentType, "content-length": asset.bytes.length, "cache-control": VENDOR_CACHE_CONTROL, "x-content-type-options": "nosniff" });
        response.end(asset.bytes);
        return;
      }
      if (request.method === "GET" && route === "/api/voice/status") {
        const policy = readVoicePolicy(runtime.config.settingsPath);
        const { talkEnabled } = readVoiceSettings(runtime.config.settingsPath);
        const sttEnabled = voice.sttEnabled();
        const ttsEnabled = voice.ttsEnabled();
        const reason = !talkEnabled ? "Talk is turned off in voice settings."
          : !sttEnabled ? "Speech-to-text is not set up. Start Henry with `henry start` so it can find whisper.cpp and a Whisper model."
          : !ttsEnabled ? "Henry can hear you but has no voice (text-to-speech is not set up); replies appear as captions."
          : undefined;
        const ttsVoiceInfo = ttsEnabled ? ttsVoiceFromEnv() : undefined;
        json(response, 200, {
          available: talkEnabled && sttEnabled, sttEnabled, ttsEnabled, talkEnabled,
          privateMode: policy.privateMode, allowWrites: policy.allowWrites, ...(reason ? { reason } : {}),
          ...(ttsVoiceInfo ? { ttsVoice: ttsVoiceInfo.voice, ttsSpeed: ttsVoiceInfo.speed } : {}),
        });
        return;
      }
      if (request.method === "GET" && url.pathname === "/api/chat/history") {
        // Back-compatible: no conversationId still answers `{ messages }` for the most
        // recently used thread. It never CREATES one — a GET stays read-only; the first
        // send is what mints a conversation.
        const store = conversations(runtime);
        const requested = url.searchParams.get("conversationId")?.trim() || "";
        const list = await store.list();
        const conversation = requested ? list.find((item) => item.id === requested) : list[0];
        if (!conversation) { json(response, requested ? 404 : 200, requested ? { error: "conversation not found" } : { conversationId: null, title: null, messages: [] }); return; }
        json(response, 200, {
          conversationId: conversation.id,
          title: conversation.title,
          messages: await store.messages(conversation.id),
        });
        return;
      }
      if (request.method === "GET" && url.pathname === "/api/conversations") {
        json(response, 200, { conversations: await conversations(runtime).list() });
        return;
      }
      if (request.method === "GET" && url.pathname === "/api/chat/commands") {
        json(response, 200, { commands: CHAT_COMMANDS });
        return;
      }
      if (request.method === "GET" && url.pathname === "/api/skills") {
        // Enumerated from disk on every request: `skills/` is edited by hand, and a new
        // skill must be usable without a restart, a build step, or a bundling pass.
        json(response, 200, { skills: await listSkills(runtime.config.rootDir) });
        return;
      }
      const attachmentRoute = url.pathname.match(/^\/api\/attachments\/([^/]+)$/);
      if (request.method === "GET" && attachmentRoute) {
        // Preview bytes for the page. Behind the same admin gate as everything else, and
        // only ids this server minted resolve to a path at all.
        const stored = await readAttachment(runtime.config.dataDir, decodeURIComponent(attachmentRoute[1]));
        if (!stored) { json(response, 404, { error: "attachment not found" }); return; }
        response.writeHead(200, {
          "content-type": stored.mime,
          "cache-control": "private, max-age=300",
          "content-security-policy": "default-src 'none'; sandbox",
          "x-content-type-options": "nosniff",
        });
        response.end(stored.bytes);
        return;
      }
      if (request.method === "GET" && url.pathname === "/holo.js") {
        response.writeHead(200, { "content-type": "application/javascript; charset=utf-8", "cache-control": "no-store" });
        response.end(await holoJs());
        return;
      }
      if (request.method === "GET" && url.pathname === "/constellation.js") {
        response.writeHead(200, { "content-type": "application/javascript; charset=utf-8", "cache-control": "no-store" });
        response.end(await constellationJs());
        return;
      }
      if (request.method === "GET" && url.pathname === "/api/health") { writeHealth(request, response, runtime); return; }
      if (request.method === "GET" && url.pathname === "/api/status") { json(response, 200, await runtime.status()); return; }
      if (request.method === "GET" && url.pathname === "/api/resources") {
        const resources = await sampleResources();
        const pending = await runtime.approvals.list("pending").catch(() => []);
        const admission = sharedAdmissionController().snapshot();
        const events = await runtime.activity.list(1).catch(() => []);
        const lastActivityAt = events[0]?.timestamp ?? null;
        json(response, 200, {
          ...resources,
          agentState: { state: admission.running > 0 ? "working" : "idle", running: admission.running, heavy: admission.heavyRunning, queued: admission.queued },
          heartbeat: { uptimeSec: Math.round(process.uptime()), lastActivityAt, lastActivityAgeSec: lastActivityAt ? Math.max(0, Math.round((Date.now() - new Date(lastActivityAt).getTime()) / 1000)) : null, pendingApprovals: pending.length },
        });
        return;
      }
      if (request.method === "GET" && url.pathname === "/api/activity") { json(response, 200, await runtime.activity.list(Number(url.searchParams.get("limit")) || 100)); return; }
      if (request.method === "GET" && url.pathname === "/api/events") {
        response.writeHead(200, {
          "content-type": "text/event-stream; charset=utf-8",
          "cache-control": "no-store",
          "connection": "keep-alive",
        });
        sseWrite(response, "hello", { timestamp: new Date().toISOString() });

        let lastSeenId: string | null = null;
        let lastAgentSeq = 0;

        const tick = async (): Promise<void> => {
          if (response.writableEnded) return;
          let events: ActivityEvent[] = [];
          // 40 (not 20): also the scan window for scanAuthAlert's 10-minute lookback below.
          try { events = await runtime.activity.list(40); } catch { /* activity log hiccup; skip this tick's diff */ }
          if (events.length) {
            const chronological = [...events].reverse(); // oldest -> newest
            const startIndex = lastSeenId ? chronological.findIndex((event) => event.id === lastSeenId) + 1 : 0;
            for (const event of chronological.slice(startIndex)) sseWrite(response, "activity", event);
            lastSeenId = chronological[chronological.length - 1].id;
          }
          try {
            const { entries, seq } = sharedAgentRegistry().changesSince(lastAgentSeq);
            for (const entry of entries) sseWrite(response, "agent", entry);
            lastAgentSeq = seq;
          } catch { /* registry hiccup; skip this tick's agent diff */ }
          try {
            const resources = await sampleResources();
            const pending = await runtime.approvals.list("pending").catch(() => []);
            const admission = sharedAdmissionController().snapshot();
            const lastActivityAt = events[0]?.timestamp ?? null;
            const lastActivityAgeSec = lastActivityAt
              ? Math.max(0, Math.round((Date.now() - new Date(lastActivityAt).getTime()) / 1000))
              : null;
            sseWrite(response, "resources", {
              ...resources,
              agentState: {
                state: admission.running > 0 ? "working" : "idle",
                running: admission.running,
                heavy: admission.heavyRunning,
                queued: admission.queued,
              },
              heartbeat: {
                uptimeSec: Math.round(process.uptime()),
                lastActivityAt,
                lastActivityAgeSec,
                pendingApprovals: pending.length,
              },
              authAlert: scanAuthAlert(events),
            });
          } catch { /* resource sampling hiccup; skip this tick's resources push */ }
        };

        // Disconnect is tracked BEFORE the first await. Registering these listeners after
        // it meant a client that dropped during that tick had already fired 'close' by the
        // time the poll interval existed, so nothing ever cleared it: one leaked timer per
        // such reconnect, forever. It also kept the process alive, which is what hung the
        // test suite after the dashboard tests.
        let closed = false;
        let interval: NodeJS.Timeout | undefined;
        const stop = (): void => { closed = true; if (interval) clearInterval(interval); };
        request.on("close", stop);
        response.on("close", stop);

        await tick();
        if (closed) return;                       // dropped mid-tick: never arm the timer
        interval = setInterval(() => { void tick(); }, EVENTS_POLL_MS);
        interval.unref?.();                       // a poll timer must never hold the process open
        return;
      }
      if (request.method === "GET" && url.pathname === "/api/agents") { json(response, 200, sharedAgentRegistry().snapshot()); return; }
      if (request.method === "GET" && url.pathname === "/api/approvals") { json(response, 200, await runtime.approvals.list()); return; }
      if (request.method === "GET" && url.pathname === "/api/workflows") { json(response, 200, await runtime.scheduler.definitions()); return; }
      if (request.method === "GET" && url.pathname === "/api/jobs") {
        json(response, 200, { summary: await runtime.jobs.store.summary(), applications: await runtime.jobs.store.list() }); return;
      }
      if (request.method === "GET" && url.pathname === "/api/settings") { json(response, 200, { provider: runtime.config.provider }); return; }
      if (request.method === "GET" && url.pathname === "/api/knowledge") {
        startDistillationInit(runtime);
        const distillation = distillationCache ?? (distillationError ? { error: distillationError } : { loading: true });
        if (knowledgeStatsCache) { json(response, 200, { stats: knowledgeStatsCache, distillation }); return; }
        if (knowledgeStatsError) { json(response, 200, { stats: null, error: knowledgeStatsError, distillation }); return; }
        try {
          await fs.access(runtime.config.knowledgeDbPath);
        } catch (error) {
          json(response, 200, { stats: null, error: error instanceof Error ? error.message : String(error), distillation });
          return;
        }
        startKnowledgeInit(runtime);
        json(response, 200, { stats: null, loading: true, distillation });
        return;
      }
      if (request.method === "GET" && url.pathname === "/api/engram/metrics") {
        json(response, 200, await engramMetricsSummary(runtime)); return;
      }
      if (request.method === "GET" && url.pathname === "/api/engram/traces") {
        const limit = Math.min(200, Math.max(1, Number(url.searchParams.get("limit")) || 40));
        json(response, 200, await engramTraces(runtime, limit)); return;
      }
      if (request.method === "GET" && url.pathname === "/api/covers") {
        const dir = path.join(runtime.config.dataDir, "cover-letters");
        try {
          const entries = await fs.readdir(dir, { withFileTypes: true });
          const files = await Promise.all(
            entries.filter((entry) => entry.isFile()).map(async (entry) => {
              const stat = await fs.stat(path.join(dir, entry.name));
              return { name: entry.name, size: stat.size, mtime: stat.mtime.toISOString() };
            }),
          );
          files.sort((a, b) => (a.mtime < b.mtime ? 1 : a.mtime > b.mtime ? -1 : 0));
          json(response, 200, files);
        } catch (error) {
          if ((error as NodeJS.ErrnoException).code === "ENOENT") { json(response, 200, []); return; }
          throw error;
        }
        return;
      }
      if (request.method === "GET" && url.pathname === "/api/memory/graph") { json(response, 200, runtime.memory.graph()); return; }
      if (request.method === "GET" && url.pathname === "/api/memory/recall") {
        const query = url.searchParams.get("q") || "";
        if (!query) { json(response, 400, { error: "q is required" }); return; }
        json(response, 200, await runtime.memory.recall(query)); return;
      }

      if (request.method === "GET" && route === "/admin/knowledge") {
        if (!roleGate(user, ["admin"], request, response)) return;
        response.writeHead(200, { "content-type": "text/html; charset=utf-8", "cache-control": "no-store" });
        response.end(await knowledgeAdminHtml());
        return;
      }
      if (request.method === "GET" && route === "/api/knowledge/domains") {
        if (!roleGate(user, ["admin"], request, response)) return;
        json(response, 200, domainPolicy(runtime.config.settingsPath));
        return;
      }

      if (!localOrigin(request, tunnelled, tunnelUrl())) { json(response, 403, { error: "cross-origin request rejected" }); return; }
      // Below the CSRF line with every other mutating route: the login form posts
      // same-origin, so the localOrigin check above is exactly the protection it wants.
      if (request.method === "POST" && route === "/login") {
        // Through the public link: the kill switch, and "not set up" until `henry admin password`.
        if (tunnelled && !remoteAdminEnabled()) { redirect(response, "/login?error=off"); return; }
        if (tunnelled && !ownerAccountExists()) { redirect(response, "/login?error=setup"); return; }
        const form = await formBody(request);
        const username = (form.get("username") || "").trim();
        const password = form.get("password") || "";
        // Throttled by USERNAME alone (auth.ts): behind the tunnel the peer is always 127.0.0.1
        // and a forwarded client address is never allowed to decide who may try a password.
        if (loginLockedFor(username) > 0) { redirect(response, "/login?error=locked"); return; }
        const account = username && password && (!tunnelled || username.toLowerCase() === OWNER_USERNAME)
          ? verifyLogin(username, password) : undefined;
        // Never echo the attempt back in the URL — no username, no reason, no timing tell.
        if (!account) {
          const locked = recordLoginFailure(username);
          if (tunnelled) loginAlerts.failure(request, locked);
          if (locked) void runtime.activity.record("workflow.failed", "Dashboard login locked after repeated failures", { remote: tunnelled }).catch(() => undefined);
          redirect(response, "/login?error=1");
          return;
        }
        clearLoginFailures(username);
        if (tunnelled) {
          loginAlerts.success(request);
          void runtime.activity.record("workflow.completed", "Owner signed in through the public link", { remote: true }).catch(() => undefined);
        }
        // Henry's dashboard is admin-only — every account lands on mission control at "/".
        // Secure when the login came through the public https link; SameSite=Strict always.
        redirect(response, "/", { "set-cookie": issueSession(account, { secure: tunnelled }).cookie });
        return;
      }
      // ---- Henry Talk voice routes (owner-only like everything above; same-origin enforced) ----
      if (request.method === "GET" && route === "/api/voice/settings") {
        json(response, 200, voiceSettingsPayload());
        return;
      }
      if (request.method === "POST" && route === "/api/voice/settings") {
        const input = await body(request);
        const before = readVoiceSettings(runtime.config.settingsPath);
        const settings = updateVoiceSettings(runtime.config.settingsPath, {
          ...(typeof input.privateMode === "boolean" ? { privateMode: input.privateMode } : {}),
          ...(typeof input.talkEnabled === "boolean" ? { talkEnabled: input.talkEnabled } : {}),
          ...(typeof input.retentionDays === "number" ? { retentionDays: input.retentionDays } : {}),
          ...(typeof input.recordAudio === "boolean" ? { recordAudio: input.recordAudio } : {}),
          ...(typeof input.audioRetentionDays === "number" ? { audioRetentionDays: input.audioRetentionDays } : {}),
        });
        if (typeof input.allowWrites === "boolean") updateSettings(runtime.config.settingsPath, { voice: { allowWrites: input.allowWrites } });
        // "Recording off" must mean nothing on disk, not just nothing new.
        const discarded = before.recordAudio && !settings.recordAudio ? transcripts().discardAllAudio() : 0;
        transcripts().prune();
        const effective = readVoicePolicy(runtime.config.settingsPath);
        await runtime.activity.record("voice.settings.updated", `Voice settings updated: private ${effective.privateMode ? "on" : "off"}, writes ${effective.allowWrites ? "on" : "off"}, text kept ${settings.retentionDays}d`, {
          voice: true, privateMode: effective.privateMode, allowWrites: effective.allowWrites, talkEnabled: settings.talkEnabled, retentionDays: settings.retentionDays, discarded,
        }).catch(() => undefined);
        json(response, 200, voiceSettingsPayload());
        return;
      }
      if (request.method === "GET" && (route === "/api/voice/greeting" || route === "/api/voice/reprompt" || route === "/api/voice/filler")) {
        if (!voice.ttsEnabled()) { json(response, 404, { error: "Speech is unavailable." }); return; }
        const kind: TalkPromptKind = route === "/api/voice/greeting" ? "greeting" : route === "/api/voice/reprompt" ? "reprompt" : "filler";
        const variant = Math.max(0, Math.min(99, Number.parseInt(url.searchParams.get("v") ?? "0", 10) || 0));
        try {
          const audio = await synthesizeCachedPrompt(promptVoice, runtime.config.dataDir, talkPromptText(kind, variant));
          response.writeHead(200, { "content-type": "audio/wav", "content-length": audio.length, "cache-control": "private, max-age=3600", "x-content-type-options": "nosniff" });
          response.end(audio);
        } catch (error) {
          json(response, error instanceof VoiceError && error.code === "timeout" ? 504 : 503, { error: error instanceof Error ? error.message : "Speech is unavailable." });
        }
        return;
      }
      if (request.method === "POST" && route === "/api/voice/talk/session") {
        const input = await body(request);
        if (input.event === "start") {
          await runtime.activity.record("talk.session.started", "Henry Talk session started", { voice: true }).catch(() => undefined);
          json(response, 200, { ok: true });
          return;
        }
        if (input.event === "end") {
          const turns = typeof input.turns === "number" && Number.isFinite(input.turns) ? Math.max(0, Math.round(input.turns)) : undefined;
          const reason = input.reason === "press" || input.reason === "sleep" || input.reason === "error" ? input.reason : undefined;
          await runtime.activity.record("talk.session.ended", "Henry Talk session ended", {
            voice: true, ...(turns !== undefined ? { turns } : {}), ...(reason ? { reason } : {}),
          }).catch(() => undefined);
          json(response, 200, { ok: true });
          return;
        }
        json(response, 400, { error: 'event must be "start" or "end"' });
        return;
      }
      if (request.method === "GET" && route === "/api/voice/transcripts") {
        // Text only: no audio paths, no legacy pre-conversion script.
        const list = transcripts().list({
          ...(url.searchParams.get("q") ? { q: url.searchParams.get("q") ?? undefined } : {}),
          limit: Number(url.searchParams.get("limit")) || 100,
        }).map((record) => ({
          id: record.id, at: record.at, surface: record.surface, state: record.state, text: record.text,
          ...(record.language ? { language: record.language } : {}),
          ...(record.durationSeconds !== undefined ? { durationSeconds: record.durationSeconds } : {}),
          ...(record.conversationId ? { conversationId: record.conversationId } : {}),
        }));
        json(response, 200, { transcripts: list });
        return;
      }
      if (request.method === "POST" && route === "/api/voice/transcribe") {
        if (!voice.sttEnabled()) { json(response, 503, { error: "Speech-to-text is not set up. Start Henry with `henry start`." }); return; }
        if (sttBusy) { json(response, 429, { error: "Another transcription is in progress. Please wait." }); return; }
        const mime = (request.headers["content-type"] || "").split(";")[0].trim().toLowerCase();
        if (mime !== "audio/wav" && mime !== "audio/x-wav") { json(response, 415, { error: "Send audio/wav." }); return; }
        const length = Number(request.headers["content-length"] || 0);
        if (length > 8 * 1024 * 1024) { json(response, 413, { error: "Audio is too large (max 8 MB)." }); return; }
        sttBusy = true;
        try {
          const audio = await binaryBody(request, 8 * 1024 * 1024);
          if (audio.length < 44 || audio.toString("ascii", 0, 4) !== "RIFF" || audio.toString("ascii", 8, 12) !== "WAVE") {
            json(response, 400, { error: "Audio must be a valid WAV file." }); return;
          }
          let language: VoiceLanguage = "auto";
          const languageHeader = request.headers["x-henry-voice-language"];
          if (typeof languageHeader === "string" && ["auto", "hi", "en", "hi-en"].includes(languageHeader)) language = languageHeader;
          // Private mode keeps nothing: no transcript row, no activity line, only the in-flight turn.
          const privateMode = readVoicePolicy(runtime.config.settingsPath).privateMode;
          const started = Date.now();
          const durationSeconds = wavDurationSeconds(audio);
          let result: { text: string; language?: string };
          try {
            result = await voice.transcribe(audio, { language, prompt: voiceVocabularyPrompt() });
          } catch (error) {
            if (!privateMode && !(error instanceof VoiceError && error.code === "disabled")) {
              transcripts().record({ surface: "talk", text: "", state: "failed", durationSeconds, bytes: audio.length, sttMs: Date.now() - started, error: error instanceof Error ? error.message : String(error) });
              await runtime.activity.record("voice.failed", "Talk voice note could not be transcribed", { voice: true, code: error instanceof VoiceError ? error.code : undefined }).catch(() => undefined);
            }
            throw error;
          }
          const sttMs = Date.now() - started;
          // Keep Whisper's native script (Devanagari and Latin as heard); src/voice/roman.ts stays
          // available but is deliberately not applied, as in Kelly after poor real-world output.
          const transcript = result.text.trim();
          if (privateMode) { json(response, 200, { text: transcript, language: result.language, private: true }); return; }
          const record = transcripts().record({ surface: "talk", text: transcript, language: result.language, durationSeconds, bytes: audio.length, sttMs });
          const audioKept = Boolean(transcripts().saveAudio(record.id, audio));
          // Timing and size only: the words stay in the transcript store, never in the log.
          await runtime.activity.record("voice.transcribed", "Talk voice note transcribed", {
            voice: true, chars: transcript.length, bytes: audio.length, sttMs, audioKept,
            ...(durationSeconds !== undefined ? { durationSeconds } : {}), ...(result.language ? { language: result.language } : {}),
          }).catch(() => undefined);
          json(response, 200, { text: transcript, transcriptId: record.id, audioKept, language: result.language });
        } catch (error) {
          const message = error instanceof Error ? error.message : "Transcription is unavailable.";
          const status = error instanceof VoiceError && error.code === "too_large" ? 413
            : error instanceof VoiceError && error.code === "invalid_audio" ? 400
            : error instanceof VoiceError && error.code === "timeout" ? 504 : 503;
          if (!response.headersSent) json(response, status, { error: message });
        } finally { sttBusy = false; }
        return;
      }
      if (request.method === "POST" && route === "/api/voice/speak") {
        if (!voice.ttsEnabled()) { json(response, 503, { error: "Text-to-speech is not set up." }); return; }
        // A page that stops listening (a press, a closed tab) drops the parts still waiting.
        const abort = new AbortController();
        response.once("close", () => { if (!response.writableFinished) abort.abort(); });
        const pending: Array<Promise<Buffer>> = [];
        try {
          const input = await body(request);
          const raw = typeof input.text === "string" ? input.text.trim() : "";
          if (!raw) { json(response, 400, { error: "text is required" }); return; }
          if (raw.length > 10_000) { json(response, 413, { error: "Text is too long (max 10,000 characters)." }); return; }
          // The server, not the page, decides what may be said: private mode's neutral line, or
          // redacted text. Whatever a client posts, nothing private reaches the speaker.
          const text = speakableForRoute(raw, readVoicePolicy(runtime.config.settingsPath));
          if (!text) { json(response, 400, { error: "nothing speakable" }); return; }
          let language: VoiceLanguage = "en";
          if (typeof input.language === "string" && ["auto", "hi", "en", "hi-en"].includes(input.language)) language = input.language;
          const synth = (piece: string): Promise<Buffer> => speech.run("owner", piece, { language, signal: abort.signal });
          if (input.chunk === true) {
            // Chunked speech: one WAV per sentence so playback starts on the first. The body is
            // `application/x-henry-wav-seq`: frames of a 4-byte big-endian length, then that many
            // bytes of a complete WAV file, until the stream ends. `first: true` (the first line
            // of a turn) splits a long first sentence at a clause so its audio starts sooner. A
            // few pieces are queued ahead of the one being written, so the next is ready when
            // this one has played.
            const pieces = speechChunks(text, { firstChunk: input.first === true });
            const ensure = (index: number): void => {
              for (let i = index; i < Math.min(pieces.length, index + OWNER_SPEAK_LOOKAHEAD); i++) pending[i] ??= synth(pieces[i]);
            };
            for (let index = 0; index < pieces.length; index++) {
              if (response.destroyed) break;
              ensure(index);
              const audio = await pending[index];
              // Headers wait for the first WAV, so a refusal can still be a JSON error.
              if (!response.headersSent) response.writeHead(200, { "content-type": "application/x-henry-wav-seq", "cache-control": "no-store", "x-content-type-options": "nosniff" });
              const prefix = Buffer.alloc(4);
              prefix.writeUInt32BE(audio.length, 0);
              response.write(prefix);
              response.write(audio);
            }
            if (!response.headersSent) response.writeHead(200, { "content-type": "application/x-henry-wav-seq", "cache-control": "no-store", "x-content-type-options": "nosniff" });
            response.end();
            return;
          }
          const audio = await synth(text);
          response.writeHead(200, { "content-type": "audio/wav", "content-length": audio.length, "cache-control": "no-store", "x-content-type-options": "nosniff" });
          response.end(audio);
        } catch (error) {
          // Chunked frames may already be on the wire; a JSON error body is no longer possible.
          if (response.headersSent || error instanceof SpeechCancelled) { if (!response.writableEnded) response.end(); }
          else if (error instanceof SpeechQueueFull) json(response, 429, { error: "Henry is already speaking. Please wait." });
          else json(response, error instanceof VoiceError && error.code === "timeout" ? 504 : error instanceof Error && error.message === "Invalid JSON body" ? 400 : 503, { error: error instanceof Error ? error.message : "Speech is unavailable." });
        } finally {
          for (const promise of pending) promise?.catch(() => undefined);
        }
        return;
      }
      if (request.method === "POST" && url.pathname === "/api/settings/provider") {
        const input = await body(request);
        json(response, 200, { provider: await runtime.setProvider(String(input.provider) as "codex" | "claude") }); return;
      }
      if (request.method === "POST" && url.pathname === "/api/ask") {
        const input = await body(request); const prompt = String(input.prompt || "");
        if (!prompt) { json(response, 400, { error: "prompt is required" }); return; }
        json(response, 200, await runtime.agent.run(prompt)); return;
      }
      if (request.method === "POST" && url.pathname === "/api/chat/send") {
        const input = await body(request);
        const rawPrompt = String(input.prompt || "").trim();
        // Slash commands are SURFACE actions the page performs itself. One that reaches
        // here is either an unknown command (answer with a clear inline message — never a
        // silent no-op, and never quietly forwarded to the model as if it were a question)
        // or a known one that belongs to the UI.
        const parsedCommand = parseCommand(rawPrompt);
        if (parsedCommand.kind === "unknown") { json(response, 400, { error: unknownCommandMessage(parsedCommand.name) }); return; }
        if (parsedCommand.kind === "command") {
          json(response, 400, { error: `/${parsedCommand.name} is a chat command — it is handled by the chat surface, not sent to Henry.` });
          return;
        }
        const prompt = unescapeMessage(rawPrompt); // `//text` sends a literal leading slash
        // Voice turn: the prompt is a speech-to-text transcript. It changes what Henry is
        // told and what is read aloud, and it can NEVER approve or execute anything (see the
        // approval rail below). transcriptId is display correlation only, validated like Kelly's.
        const voiceMode = input.voice === true;
        const transcriptId = voiceMode && typeof input.transcriptId === "string" && /^[A-Za-z0-9-]{1,64}$/.test(input.transcriptId) ? input.transcriptId : undefined;
        const voicePolicy: VoicePolicy | undefined = voiceMode ? readVoicePolicy(runtime.config.settingsPath) : undefined;
        const voiceDone = (reply: string): Record<string, unknown> => voicePolicy
          ? { spoken: finalizeSpoken(speakableSummary({ reply }), voicePolicy), ...(transcriptId ? { transcriptId } : {}) }
          : {};
        const store = conversations(runtime);
        const { refs: attachmentRefs, paths: attachmentPaths } = await resolveAttachments(runtime, input.attachments);
        if (!prompt && !attachmentRefs.length) { json(response, 400, { error: "prompt is required" }); return; }
        const requestedSkill = typeof input.skill === "string" ? input.skill.trim() : "";
        const skill = requestedSkill ? await loadSkill(runtime.config.rootDir, requestedSkill) : undefined;
        if (requestedSkill && !skill) { json(response, 400, { error: `Unknown skill: ${requestedSkill}` }); return; }
        const requestedConversation = typeof input.conversationId === "string" ? input.conversationId.trim() : "";
        const conversation = requestedConversation
          ? await store.get(requestedConversation)
          : await store.ensureActive();
        if (!conversation) { json(response, 404, { error: "conversation not found" }); return; }
        const generation = store.generation(conversation.id);
        const userMessage = {
          role: "user",
          text: prompt,
          at: new Date().toISOString(),
          ...(attachmentRefs.length ? { attachments: attachmentRefs } : {}),
          ...(skill ? { skill: skill.name } : {}),
        } as const;
        const startSse = (): void => {
          if (response.headersSent) return;
          response.writeHead(200, {
            "content-type": "text/event-stream; charset=utf-8",
            "cache-control": "no-store",
            "connection": "keep-alive",
          });
        };
        const appendUser = async (): Promise<boolean> => {
          if (store.generation(conversation.id) !== generation) return false;
          // Append BEFORE committing SSE headers (audit 2026-08-09 B-H1): a failed
          // write after writeHead made the outer catch call json() on a headers-sent
          // response, and that second throw killed the whole process (repl included).
          await store.append(conversation.id, [userMessage], { ifGeneration: generation });
          return store.generation(conversation.id) === generation;
        };
        const composed = [
          skill ? skillGuidanceBlock(skill) : "",
          attachmentPromptBlock(attachmentPaths),
          prompt,
        ].filter(Boolean).join("\n\n");
        const reflex = attachmentPaths.length === 0 && !skill ? reflexKind(prompt) : undefined;
        if (reflex) {
          if (!await appendUser()) { json(response, 409, { error: "conversation changed; send again" }); return; }
          startSse();
          try {
            const localAnswer = renderReflex(reflex, await runtime.reflexSnapshot(), Date.now());
            await store.append(conversation.id, [{ role: "henry", text: localAnswer, at: new Date().toISOString() }], { ifGeneration: generation });
            sseWrite(response, "token", { text: localAnswer });
            sseWrite(response, "done", { response: localAnswer, provider: "local", durationMs: 0, conversationId: conversation.id, ...voiceDone(localAnswer) });
          } catch (error) {
            sseWrite(response, "error", { error: error instanceof Error ? error.message : String(error) });
          }
          response.end();
          return;
        }
        await serializeConversationRun(conversation.id, async () => {
          if (!await appendUser()) {
            startSse();
            sseWrite(response, "error", { error: "Conversation changed before this turn could start; send again." });
            return;
          }
          startSse();
          const writableVoice = voicePolicy?.allowWrites === true;
          if (writableVoice) activeWritableVoiceTurns += 1;
          try {
            // THE VOICE APPROVAL RAIL: a spoken transcript is never approval. A voice turn skips
            // the typed approval grammar entirely, so "approve <id>", "approve: <body>", "post
            // it" etc. said aloud reach the model as ordinary words (and the model is told it
            // cannot approve or send on this turn) instead of executing a staged action.
            const approvalResult = voiceMode
              ? undefined
              : activeWritableVoiceTurns > 0 && explicitApprovalTarget(prompt)
                ? VOICE_TURN_IN_FLIGHT_REFUSAL
                : await executeExplicitApproval(runtime, prompt);
            if (approvalResult !== undefined) {
              await store.append(conversation.id, [{ role: "henry", text: approvalResult, at: new Date().toISOString() }], { ifGeneration: generation });
              sseWrite(response, "done", { response: approvalResult, provider: "local", durationMs: 0, conversationId: conversation.id });
              return;
            }
            // Images ride the EXISTING vision path: local file paths in the prompt with the
            // provider pinned to claude (same mechanism as src/screenshots/service.ts). The pin
            // is stated out loud rather than applied silently — if the active provider is codex
            // it cannot read images, and the user is told which model actually saw them.
            const visionPin = attachmentPaths.length > 0;
            if (visionPin && runtime.config.provider !== "claude") {
              sseWrite(response, "notice", {
                text: `${runtime.config.provider} can't read images — this turn was routed to Claude so the attachment could be seen.`,
              });
            }
            // Same surface-session model as the REPL, one surface PER CONVERSATION:
            // provider-side context persists across messages in a thread and never
            // bleeds between threads. `voice` rides to the agent's prompt builder only.
            const streamHandler = chatStreamHandler((event, data) => sseWrite(response, event, data), voicePolicy);
            // Henry Talk plays a holding phrase ONLY after a `gathering` event: the words clearly
            // ask for research or a lookup, or the provider actually starts a command, tool call,
            // or web search (src/voice/intent.ts). Once per turn, voice turns only, and the event
            // never carries the command or its arguments.
            let gatheringSent = false;
            const signalGathering = (reason: "request" | "tool"): void => {
              if (!voiceMode || gatheringSent) return;
              gatheringSent = true;
              sseWrite(response, "gathering", { reason });
            };
            const onEvent = voiceMode
              ? (event: ProviderEvent): void => { if (!gatheringSent && isToolStart(event.parsed)) signalGathering("tool"); streamHandler(event); }
              : streamHandler;
            if (voiceMode && isLookupRequest(prompt)) signalGathering("request");
            // allowWrites decides the sandbox: absent/false → agent.run makes the turn read-only.
            const voiceOption = voicePolicy ? { voice: { privateMode: voicePolicy.privateMode, allowWrites: voicePolicy.allowWrites } } : {};
            const runOptions = { surface: conversation.surface, onEvent, ...voiceOption };
            const turn = attachmentPaths.length === 0
              ? isLongResearchAsk(composed) || classifyIntentTier(composed) === "t0"
                ? runtime.startInteractiveTurn(composed, runOptions)
                : { delegated: false as const, completion: runtime.agent.run(composed, runOptions) }
              : { delegated: false as const, completion: runtime.agent.run(composed, {
              surface: conversation.surface,
              provider: "claude" as const,
              onEvent,
              ...voiceOption,
            }) };
            if (turn.delegated) {
              // Write the acknowledgement to the socket before the first await.
              // dispatchAndReport starts on a microtask, so this ordering guarantees
              // even an instant fake/worker cannot stream a report token first.
              sseWrite(response, "token", { text: `${turn.acknowledgement}\n\n` });
              if (voicePolicy) sseWrite(response, "spoken", { text: finalizeSpoken(turn.acknowledgement, voicePolicy, "working") });
              sseWrite(response, "notice", { text: `Luna research · ${researchWorkerLabel(runtime.config)}` });
            }
            const result = await turn.completion;
            if (result.limited) {
              // Quota exhaustion means unanswered, not an empty Henry reply and
              // not a broken task. Preserve the user's turn and surface a typed
              // retryable state to the web client; never append blank assistant text.
              sseWrite(response, "error", { error: result.error ?? "Every configured provider is out of quota.", limited: true });
              return;
            }
            // A voice reply's ```spoken fence is speech only: it never reaches chat history or
            // the displayed response. `done.spoken` is the finalized (redacted / private-mode)
            // line for a client that only waits for completion.
            const displayResponse = voicePolicy ? stripSpokenBlock(result.response) : result.response;
            // The transcript records the authoritative final response even if the
            // browser tab bailed mid-stream — reload shows the full reply.
            await store.append(conversation.id, [
              ...(turn.delegated ? [{ role: "henry" as const, text: turn.acknowledgement, at: new Date().toISOString() }] : []),
              { role: "henry", text: displayResponse, at: new Date().toISOString() },
            ], { ifGeneration: generation });
            sseWrite(response, "done", { response: displayResponse, provider: result.provider, durationMs: result.durationMs, conversationId: conversation.id, ...voiceDone(result.response) });
          } catch (error) {
            sseWrite(response, "error", { error: error instanceof Error ? error.message : String(error) });
          } finally {
            if (writableVoice) activeWritableVoiceTurns -= 1;
          }
        });
        response.end();
        return;
      }
      if (request.method === "POST" && url.pathname === "/api/chat/clear") {
        const input = await body(request);
        const store = conversations(runtime);
        const requested = typeof input.conversationId === "string" ? input.conversationId.trim() : "";
        const conversation = requested ? await store.get(requested) : (await store.list())[0];
        if (!conversation) { json(response, 200, { cleared: true, conversationId: null }); return; }
        await store.clear(conversation.id);
        // Fresh conversation = fresh provider context: drop that conversation's session.
        runtime.agent.providerRunner.sessions().reset(conversation.surface);
        json(response, 200, { cleared: true, conversationId: conversation.id });
        return;
      }
      if (request.method === "POST" && url.pathname === "/api/conversations") {
        const input = await body(request);
        const title = typeof input.title === "string" ? input.title : undefined;
        json(response, 200, { conversation: await conversations(runtime).create(title) });
        return;
      }
      const conversationRoute = url.pathname.match(/^\/api\/conversations\/([^/]+)$/);
      if (conversationRoute && (request.method === "PATCH" || request.method === "DELETE")) {
        const id = decodeURIComponent(conversationRoute[1]);
        const store = conversations(runtime);
        const existing = await store.get(id);
        if (!existing) { json(response, 404, { error: "conversation not found" }); return; }
        if (request.method === "DELETE") {
          await store.remove(id);
          // The thread is gone; so is the provider context that belonged to it.
          runtime.agent.providerRunner.sessions().reset(existing.surface);
          json(response, 200, { deleted: true, id });
          return;
        }
        const input = await body(request);
        const title = typeof input.title === "string" ? input.title.trim() : "";
        if (!title) { json(response, 400, { error: "title is required" }); return; }
        json(response, 200, { conversation: await store.rename(id, title) });
        return;
      }
      if (request.method === "POST" && url.pathname === "/api/attachments") {
        // Raw binary upload (no multipart parser, no dependency): the file is the body,
        // its name rides in a header. Stored locally only; never logged, never decoded as text.
        const declared = String(request.headers["content-type"] || "").split(";")[0].trim();
        const rawName = request.headers["x-filename"];
        let bytes: Buffer;
        try { bytes = await binaryBody(request, MAX_ATTACHMENT_BYTES); }
        catch (error) { json(response, 413, { error: error instanceof Error ? error.message : String(error) }); return; }
        let name = "";
        if (typeof rawName === "string") { try { name = decodeURIComponent(rawName); } catch { name = rawName; } }
        const saved = await saveAttachment(runtime.config.dataDir, bytes, { name, mime: declared });
        if ("error" in saved) { json(response, 400, { error: saved.error }); return; }
        json(response, 200, { attachment: { id: saved.id, name: saved.name, mime: saved.mime, size: saved.size } });
        return;
      }
      if (request.method === "POST" && url.pathname === "/api/dispatch") {
        const input = await body(request); const role = String(input.role || "architect"); const task = String(input.task || "");
        if (!task) { json(response, 400, { error: "task is required" }); return; }
        json(response, 200, await runtime.luna.dispatch(role, task, { allowEdits: input.allowEdits === true })); return;
      }
      if (request.method === "POST" && url.pathname === "/api/engram/recall") {
        const input = await body(request);
        const query = String(input.query || "").trim();
        if (!query) { json(response, 400, { error: "query is required" }); return; }
        const store = input.store === "knowledge" ? "knowledge" : "personal";
        const k = Math.min(50, Math.max(1, Math.trunc(Number(input.k)) || 8));
        const startedAt = Date.now();
        // Read-only lab recall: bypass HenryMemory/KnowledgeBase's recall() wrappers (which
        // mark-used + reinforce on every call) and hit the engine directly with those signals
        // off, exactly like runtime.memory.recall does for the real path minus the side effects.
        const engine = store === "knowledge" ? runtime.knowledge.engine : runtime.memory.engine;
        try {
          const trace = await engine.recallTrace(query, { k, associative: true, markUsed: false, reinforce: false });
          json(response, 200, {
            results: trace.results.map((result) => ({
              id: result.id,
              content: result.content.slice(0, 300),
              source: result.source,
              tier: result.tier,
              score: result.score,
              why: result.why,
            })),
            activation: {
              seeds: trace.trace.seeds.map((seed) => seed.id),
              activated: trace.trace.activations.map((activation) => activation.id),
            },
            latencyMs: Date.now() - startedAt,
          });
        } catch (error) {
          json(response, 200, {
            results: [],
            activation: { seeds: [], activated: [] },
            latencyMs: Date.now() - startedAt,
            error: error instanceof Error ? error.message : String(error),
          });
        }
        return;
      }
      if (request.method === "POST" && url.pathname === "/api/relogin") {
        const input = await body(request);
        const provider = input.provider === "codex" || input.provider === "claude" ? input.provider : null;
        if (!provider) { json(response, 400, { error: 'provider must be "codex" or "claude"' }); return; }
        try {
          await relogin(provider);
          json(response, 200, { ok: true, provider });
        } catch (error) {
          json(response, 500, { ok: false, error: error instanceof Error ? error.message : String(error) });
        }
        return;
      }
      if (request.method === "POST" && route === "/api/knowledge/domains") {
        if (!roleGate(user, ["admin"], request, response)) return;
        const input = await body(request);
        const domain = typeof input.domain === "string" ? input.domain : "";
        if (!domain || typeof input.enabled !== "boolean") {
          json(response, 400, { error: "body must be { domain: string, enabled: boolean }" });
          return;
        }
        try {
          setDomainEnabled(runtime.config.settingsPath, domain, input.enabled);
        } catch (error) {
          json(response, 400, { error: error instanceof Error ? error.message : String(error) });
          return;
        }
        json(response, 200, domainPolicy(runtime.config.settingsPath));
        return;
      }
      const approval = url.pathname.match(/^\/api\/approvals\/([^/]+)\/(approve|execute|approve-execute|retry)$/);
      if (request.method === "POST" && approval) {
        const id = decodeURIComponent(approval[1]);
        if (activeWritableVoiceTurns > 0 && approval[2] !== "retry") { json(response, 409, { error: VOICE_TURN_IN_FLIGHT_REFUSAL }); return; }
        if (approval[2] === "approve") { await runtime.approve(id); json(response, 200, { ok: true }); return; }
        // This route is reached only by the local dashboard's explicit confirmation
        // dialog. It preserves both state transitions while removing error-prone
        // copy/paste of two terminal commands.
        if (approval[2] === "approve-execute") {
          await runtime.approve(id);
          json(response, 200, { ok: true, result: await runtime.executeApproval(id) }); return;
        }
        if (approval[2] === "retry") {
          const failed = await runtime.approvals.get(id);
          if (!failed || failed.kind !== "social.x-post" || failed.status !== "failed") {
            json(response, 400, { error: "Only a failed X post can be retried" }); return;
          }
          const retry = await runtime.approvals.create({
            kind: failed.kind, title: failed.title, body: failed.body, payload: failed.payload,
          });
          json(response, 200, { ok: true, approvalId: retry.id }); return;
        }
        json(response, 200, { ok: true, result: await runtime.executeApproval(id) }); return;
      }
      json(response, 404, { error: "not found" });
    } catch (error) {
      // headersSent guard (audit 2026-08-09 B-H1): once a streaming/HTML response has
      // committed headers, a second writeHead throws INSIDE this catch — an unhandled
      // rejection that takes down the process. End the stream instead.
      if (response.headersSent) { if (!response.writableEnded) response.end(); }
      else json(response, 500, { error: error instanceof Error ? error.message : String(error) });
    }
  });
  // Attachment retention runs with the dashboard (owner's decision: 30 days) and stops with it.
  const attachmentPurge = scheduleAttachmentPurge(runtime);
  server.on("close", () => {
    clearInterval(attachmentPurge);
    tunnelWatch();
    void publicSurface.close().catch(() => undefined);
    try { transcriptStore?.close(); } catch { /* already closed */ }
    transcriptStore = undefined;
  });
  server.listen(runtime.config.port, runtime.config.host);
  return server;
}
