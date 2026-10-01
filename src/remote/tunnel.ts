import net from "node:net";
import path from "node:path";
import { EventEmitter } from "node:events";
import type { ChildProcess, spawn as spawnType } from "node:child_process";
import type { ActivityKind } from "../types.ts";

/**
 * Henry's public-link tunnel (ported from Kelly's src/remote/tunnel.ts, Cloudflare named tunnel
 * only). Henry never changes its bind address and never sets allowRemoteDashboard: the dashboard
 * stays on 127.0.0.1. This module only starts and supervises `cloudflared tunnel run`, which
 * forwards the owner's public hostname into the loopback dashboard. Everything that arrives that
 * way is gated in src/dashboard/server.ts: without an owner session only the public face's
 * allowlist (src/public/surface.ts) and the owner's login answer.
 *
 * READINESS, NOT LIVENESS. A live cloudflared process is not a live link: after the machine sleeps,
 * cloudflared can stay running with zero connections to Cloudflare (visitors get error 1033). So
 * cloudflared is started with `--metrics 127.0.0.1:<free port>` and its `GET /ready` endpoint is
 * polled (every 10 s by default). status().active is true only while /ready reports
 * readyConnections > 0. If the link stays not-ready for 30 s (no connections, or the metrics
 * endpoint unreachable), or a poll fires far later than scheduled (the machine slept and woke),
 * cloudflared is killed and restarted through the same exponential backoff as an unexpected exit.
 *
 * Process spawning, the readiness probe, the port picker, and the clock/timers are all injected
 * (TunnelDeps) so tests never run a real binary, and tests/isolate.mjs forces HENRY_TUNNEL=off and
 * points HENRY_CLOUDFLARED_PATH at a missing file.
 */

export type TunnelMode = "off" | "cloudflare";

export interface TunnelStatus {
  mode: TunnelMode;
  active: boolean;
  url?: string;
  since?: string;
  restarts: number;
  lastError?: string;
  binary?: string;
  /** true for cloudflare mode: the link is reachable by anyone. */
  public?: boolean;
  /** Connections cloudflared's /ready reported on the last poll (undefined before the first poll
   *  of the current process, or when its metrics endpoint did not answer). */
  readyConnections?: number;
  /** When /ready last reported at least one connection. */
  lastReadyAt?: string;
}

/** Why a link went down: the `reason` on a remote.failed status event. */
export type TunnelLossReason = "no-connections" | "metrics-unreachable" | "wake-from-sleep" | "exited";

/** One /ready poll. `ready` means HTTP 200 with readyConnections > 0. */
export interface ReadinessProbeResult {
  ready: boolean;
  readyConnections: number;
  /** The metrics endpoint did not answer at all (refused, timed out, not HTTP). */
  unreachable?: boolean;
}

export interface TunnelReadinessOptions {
  /** How often /ready is polled. */
  intervalMs: number;
  /** Per-poll HTTP timeout. */
  timeoutMs: number;
  /** Not ready continuously this long (after this process was ready once) -> restart cloudflared. */
  unhealthyMs: number;
  /** Before a fresh cloudflared's first readiness, how long it may take to connect. */
  startupGraceMs: number;
  /** A poll firing this much later than scheduled means the machine slept: restart cloudflared. */
  wakeGapMs: number;
}

export const DEFAULT_READINESS: Readonly<TunnelReadinessOptions> = Object.freeze({
  intervalMs: 10_000,
  timeoutMs: 3_000,
  unhealthyMs: 30_000,
  startupGraceMs: 45_000,
  wakeGapMs: 30_000,
});

export interface TunnelConfig {
  mode: TunnelMode;
  port: number;
  cloudflaredPath: string;
  cloudflareTunnel?: string;
  /** HENRY_PUBLIC_HOST, e.g. "henry.your-domain.com". Reported as status().url once cloudflared
   *  reports a ready connection, instead of scraping a hostname from its log. */
  publicHost?: string;
}

/** The one ActivityLog method the tunnel uses (kept structural so tests can pass a recorder). */
export interface TunnelActivity {
  record(kind: ActivityKind, message: string, metadata?: Record<string, unknown>): Promise<unknown>;
}

export interface TunnelDeps {
  spawn?: typeof spawnType;
  which?: (binary: string) => Promise<boolean>;
  now?: () => number;
  sleep?: (ms: number) => Promise<void>;
  /**
   * Returns a reason the public surface cannot be exposed yet (e.g. no published knowledge pack),
   * or undefined when it is ready. The tunnel refuses to start while a reason is returned: Henry
   * never answers the public from nothing.
   */
  preflight?: () => string | undefined;
  /** Picks a free loopback port for cloudflared's --metrics listener. Default: pickLoopbackPort. */
  freePort?: () => Promise<number>;
  /** Polls cloudflared's readiness endpoint. Default: probeReady (fetch with a timeout). */
  probe?: (url: string, timeoutMs: number) => Promise<ReadinessProbeResult>;
  /** Timer seam for the readiness poller (with `now`, lets tests simulate a sleep/wake gap). */
  setTimer?: (callback: () => void, ms: number) => unknown;
  clearTimer?: (handle: unknown) => void;
  /** Overrides for the readiness thresholds (tests use small values). */
  readiness?: Partial<TunnelReadinessOptions>;
}

const BACKOFF_INITIAL_MS = 5_000;
const BACKOFF_MAX_MS = 60_000;
const STOP_GRACE_MS = 5_000;
const MAX_MESSAGE_LEN = 240;
const MAX_BUFFER_LEN = 4_000;

/** cloudflared's own default metrics ports. Never chosen here, so this never collides with another
 *  cloudflared that auto-bound one of them. */
const CLOUDFLARED_DEFAULT_METRICS_PORTS = new Set([20241, 20242, 20243, 20244, 20245]);

function errMessage(error: unknown): string {
  return error instanceof Error ? error.message : String(error);
}

function bounded(message: string): string {
  return message.length > MAX_MESSAGE_LEN ? `${message.slice(0, MAX_MESSAGE_LEN)}...` : message;
}

/**
 * A free 127.0.0.1 port: bind port 0, read what the OS gave, close, return it. Retries if it lands
 * on a cloudflared default metrics port or the bind fails. The port can still be taken between the
 * close and cloudflared's own bind; then /ready never answers, and the readiness check restarts
 * cloudflared with a freshly picked port.
 */
export async function pickLoopbackPort(attempts = 5): Promise<number> {
  let lastError: unknown;
  for (let attempt = 0; attempt < attempts; attempt += 1) {
    try {
      const port = await new Promise<number>((resolve, reject) => {
        const server = net.createServer();
        server.unref();
        server.once("error", reject);
        server.listen(0, "127.0.0.1", () => {
          const address = server.address();
          const picked = address && typeof address === "object" ? address.port : 0;
          server.close(() => resolve(picked));
        });
      });
      if (port > 0 && !CLOUDFLARED_DEFAULT_METRICS_PORTS.has(port)) return port;
    } catch (error) {
      lastError = error;
    }
  }
  throw new Error(`could not find a free loopback port for cloudflared metrics${lastError ? `: ${errMessage(lastError)}` : ""}`);
}

/** GET <metrics>/ready. Never throws: anything but a 200 with readyConnections > 0 is not ready. */
export async function probeReady(url: string, timeoutMs: number): Promise<ReadinessProbeResult> {
  let response: Response;
  try {
    response = await fetch(url, { signal: AbortSignal.timeout(timeoutMs), redirect: "error" });
  } catch {
    return { ready: false, readyConnections: 0, unreachable: true };
  }
  let readyConnections = 0;
  try {
    const body = await response.json() as { readyConnections?: unknown } | null;
    const count = Number(body?.readyConnections);
    readyConnections = Number.isFinite(count) && count > 0 ? Math.floor(count) : 0;
  } catch { /* a body that is not JSON counts as zero connections */ }
  if (response.status !== 200) readyConnections = 0;
  return { ready: readyConnections > 0, readyConnections };
}

const LOSS_TEXT: Record<TunnelLossReason, string> = {
  "no-connections": "cloudflared is running but has no connections to Cloudflare",
  "metrics-unreachable": "cloudflared's readiness endpoint is not answering",
  "wake-from-sleep": "this machine woke from sleep",
  exited: "cloudflared exited",
};

/**
 * Maps common `cloudflared tunnel run` output to a plain-English sentence with the fix. Returns
 * undefined when nothing known matches, so the caller falls back to the generic exit message.
 */
export function classifyCloudflareFailure(output: string, hostOrTunnel?: string): string | undefined {
  const text = output.toLowerCase();
  if (!text.trim()) return undefined;
  const setupTarget = hostOrTunnel ?? "<hostname>";
  if (text.includes("cannot determine default origin certificate") || text.includes("cert.pem")) {
    return `Cloudflare tunnel is not set up on this Mac yet. Run \`henry tunnel setup ${setupTarget}\`, then try again.`;
  }
  if (text.includes("tunnel not found") || (text.includes("credentials file") && (text.includes("not found") || text.includes("missing") || text.includes("no such file")))) {
    return `Cloudflare tunnel is not set up on this Mac yet. Run \`henry tunnel setup ${setupTarget}\`, then try again.`;
  }
  if (text.includes("failed to dial") || text.includes("network is unreachable") || text.includes("no such host") || text.includes("connection refused")) {
    return "Could not reach Cloudflare. Check the internet connection on this Mac; Henry keeps retrying.";
  }
  return undefined;
}

/**
 * Emitted every time record() logs a remote.started/remote.failed/remote.stopped transition,
 * never on a no-op. src/remote/announce.ts awaits the first one after start().
 */
export interface TunnelStatusEvent {
  kind: ActivityKind;
  status: TunnelStatus;
  /** On remote.failed: why a running cloudflared was declared down or restarted. */
  reason?: TunnelLossReason;
}

export class TunnelManager extends EventEmitter {
  private _active = false;
  private stopped = true;
  private status_: TunnelStatus;
  private readonly sleep: (ms: number) => Promise<void>;
  private readonly now: () => number;
  private readonly setTimer: (callback: () => void, ms: number) => unknown;
  private readonly clearTimer: (handle: unknown) => void;
  private readonly readiness: TunnelReadinessOptions;
  private cfChild?: ChildProcess;
  private cfBuffer = "";
  private cfBackoff = BACKOFF_INITIAL_MS;
  private cfStopping = false;
  private cfClassifiedError?: string;
  /** Bumped per spawned cloudflared; a poll result for an older process is ignored. */
  private cfGeneration = 0;
  private cfMetricsPort?: number;
  /** Set while this manager is killing cloudflared to restart it (readiness or wake). */
  private cfRecovering?: TunnelLossReason;
  private pollTimer?: unknown;
  private pollDueAt = 0;
  private probing = false;
  /** When the current process stopped being ready (its spawn time until the first readiness). */
  private notReadySince?: number;
  private readyOnce = false;

  constructor(
    private readonly config: TunnelConfig,
    private readonly activity: TunnelActivity,
    private readonly deps: TunnelDeps,
  ) {
    super();
    this.status_ = { mode: config.mode, active: false, restarts: 0 };
    this.sleep = deps.sleep ?? ((ms) => new Promise((resolve) => setTimeout(resolve, ms)));
    this.now = deps.now ?? (() => Date.now());
    this.setTimer = deps.setTimer ?? ((callback, ms) => { const handle = setTimeout(callback, ms); handle.unref?.(); return handle; });
    this.clearTimer = deps.clearTimer ?? ((handle) => clearTimeout(handle as NodeJS.Timeout));
    this.readiness = { ...DEFAULT_READINESS, ...deps.readiness };
  }

  get active(): boolean {
    return this._active;
  }

  status(): TunnelStatus {
    return {
      mode: this.config.mode,
      active: this._active,
      url: this._active ? this.status_.url : undefined,
      since: this._active ? this.status_.since : undefined,
      restarts: this.status_.restarts,
      lastError: this._active ? undefined : this.status_.lastError,
      binary: this.status_.binary,
      public: this.config.mode === "cloudflare" ? true : undefined,
      readyConnections: this.status_.readyConnections,
      lastReadyAt: this.status_.lastReadyAt,
    };
  }

  /** The --metrics address of the running cloudflared (tests and diagnostics). */
  get metricsAddress(): string | undefined {
    return this.cfMetricsPort ? `127.0.0.1:${this.cfMetricsPort}` : undefined;
  }

  async start(): Promise<TunnelStatus> {
    if (this.config.mode === "off") {
      this.stopped = true;
      this._active = false;
      return this.status();
    }
    this.stopped = false;
    this.status_.binary = path.basename(this.config.cloudflaredPath);
    if (!this.config.cloudflareTunnel) {
      return this.fail("HENRY_CLOUDFLARE_TUNNEL is not set. Run `henry tunnel setup <hostname>` first.");
    }
    const notReady = this.deps.preflight?.();
    if (notReady) return this.fail(notReady);
    if (!(await this.which(this.config.cloudflaredPath))) {
      return this.fail(`${this.status_.binary} was not found. Henry does not install binaries; run \`brew install cloudflared\`.`);
    }
    this.cfBackoff = BACKOFF_INITIAL_MS;
    this.status_.restarts = 0;
    await this.spawnCloudflared();
    return this.status();
  }

  async stop(): Promise<void> {
    this.stopped = true;
    this.stopPoller();
    if (this.config.mode !== "cloudflare") return;
    this.cfStopping = true;
    this._active = false;
    const child = this.cfChild;
    if (!child) {
      this.cfStopping = false;
      await this.record("remote.stopped", "Cloudflare tunnel stopped", { mode: "cloudflare", binary: this.status_.binary });
      return;
    }
    child.kill("SIGTERM");
    await Promise.race([
      new Promise<void>((resolve) => {
        child.once("close", () => resolve());
        child.once("exit", () => resolve());
      }),
      this.sleep(STOP_GRACE_MS).then(() => {
        if (this.cfChild === child) child.kill("SIGKILL");
      }),
    ]);
    this.cfChild = undefined;
    await this.record("remote.stopped", "Cloudflare tunnel stopped", { mode: "cloudflare", binary: this.status_.binary });
  }

  private async which(binaryPath: string): Promise<boolean> {
    if (!this.deps.which) return false;
    try {
      return await this.deps.which(binaryPath);
    } catch {
      return false;
    }
  }

  private async record(kind: ActivityKind, message: string, metadata?: Record<string, unknown>, reason?: TunnelLossReason): Promise<void> {
    // Emitted synchronously, before the (possibly slow) activity write, so a listener waiting on
    // the next transition never blocks on disk I/O.
    this.emit("status", { kind, status: this.status(), ...(reason ? { reason } : {}) } satisfies TunnelStatusEvent);
    try {
      await this.activity.record(kind, bounded(message), metadata);
    } catch {
      /* activity logging must never break the tunnel */
    }
  }

  private async fail(reason: string): Promise<TunnelStatus> {
    this._active = false;
    this.status_.lastError = reason;
    await this.record("remote.failed", reason, { mode: this.config.mode, binary: this.status_.binary });
    return this.status();
  }

  private async spawnCloudflared(): Promise<void> {
    if (!this.deps.spawn) {
      this.status_.lastError = "no process spawner configured";
      void this.record("remote.failed", this.status_.lastError, { mode: "cloudflare", binary: this.status_.binary });
      return;
    }
    this.cfBuffer = "";
    this.cfClassifiedError = undefined;
    this.cfRecovering = undefined;
    let metricsPort: number;
    try {
      metricsPort = await (this.deps.freePort ?? pickLoopbackPort)();
    } catch (error) {
      if (this.stopped) return;
      this.status_.lastError = `could not start cloudflared: ${errMessage(error)}`;
      void this.record("remote.failed", this.status_.lastError, { mode: "cloudflare", binary: this.status_.binary });
      this.scheduleRestart();
      return;
    }
    if (this.stopped) return;
    let child: ChildProcess;
    try {
      // --no-autoupdate and --metrics are `tunnel` flags, so they sit before `run`. --metrics binds
      // cloudflared's readiness endpoint to a loopback port this process picked (never cloudflared's
      // shared defaults), so the poller reads THIS cloudflared's /ready. --url means cloudflared
      // needs no ~/.cloudflared/config.yml ingress; the named tunnel (created by `henry tunnel
      // setup`) already owns the DNS route to this hostname. Never a shell.
      child = this.deps.spawn(this.config.cloudflaredPath, [
        "tunnel",
        "--no-autoupdate",
        "--metrics",
        `127.0.0.1:${metricsPort}`,
        "run",
        "--url",
        `http://127.0.0.1:${this.config.port}`,
        this.config.cloudflareTunnel ?? "",
      ], { shell: false, stdio: ["ignore", "pipe", "pipe"] });
    } catch (error) {
      this.status_.lastError = `could not start cloudflared: ${errMessage(error)}`;
      void this.record("remote.failed", this.status_.lastError, { mode: "cloudflare", binary: this.status_.binary });
      this.scheduleRestart();
      return;
    }
    this.cfChild = child;
    this.cfMetricsPort = metricsPort;
    this.cfGeneration += 1;
    this.readyOnce = false;
    this.notReadySince = this.now();
    this.status_.readyConnections = undefined;
    child.stdout?.on("data", (chunk: Buffer | string) => this.onOutput(String(chunk)));
    child.stderr?.on("data", (chunk: Buffer | string) => this.onOutput(String(chunk)));
    // 'error' and 'close' can both fire for one child; only the first one counts.
    let exited = false;
    const exit = (code: number | null): void => {
      if (exited) return;
      exited = true;
      this.onExit(code);
    };
    child.once("error", (error: Error) => {
      this.status_.lastError = `cloudflared error: ${errMessage(error)}`;
      exit(null);
    });
    child.once("close", (code: number | null) => exit(code));
    this.schedulePoll(this.readiness.intervalMs);
  }

  private onOutput(chunk: string): void {
    this.cfBuffer = (this.cfBuffer + chunk).slice(-MAX_BUFFER_LEN);
    if (!this.cfClassifiedError) {
      const known = classifyCloudflareFailure(this.cfBuffer, this.config.publicHost ?? this.config.cloudflareTunnel);
      if (known) this.cfClassifiedError = known;
    }
    // The log line is only a hint to check now: the link is active when /ready says so.
    if (!this._active && chunk.includes("Registered tunnel connection")) void this.poll(this.cfGeneration);
  }

  /* ------------------------- readiness ------------------------- */

  private schedulePoll(delayMs: number): void {
    this.stopPoller();
    if (this.stopped || !this.cfChild) return;
    const generation = this.cfGeneration;
    this.pollDueAt = this.now() + delayMs;
    this.pollTimer = this.setTimer(() => {
      this.pollTimer = undefined;
      void this.onPollTimer(generation);
    }, delayMs);
  }

  private stopPoller(): void {
    if (this.pollTimer !== undefined) this.clearTimer(this.pollTimer);
    this.pollTimer = undefined;
  }

  private async onPollTimer(generation: number): Promise<void> {
    if (this.stopped || generation !== this.cfGeneration || !this.cfChild) return;
    // A timer that fires far later than it was due means the process was frozen: the machine slept.
    // Cloudflare has long since dropped this cloudflared's connections, so restart it rather than
    // trust whatever it reports in the first seconds after wake.
    const lateBy = this.now() - this.pollDueAt;
    if (lateBy > this.readiness.wakeGapMs) {
      this.recover("wake-from-sleep");
      return;
    }
    await this.poll(generation);
    if (generation === this.cfGeneration && !this.cfRecovering) this.schedulePoll(this.readiness.intervalMs);
  }

  private async poll(generation: number): Promise<void> {
    if (this.probing || !this.cfMetricsPort) return;
    this.probing = true;
    let result: ReadinessProbeResult;
    try {
      result = await (this.deps.probe ?? probeReady)(`http://127.0.0.1:${this.cfMetricsPort}/ready`, this.readiness.timeoutMs);
    } catch {
      result = { ready: false, readyConnections: 0, unreachable: true };
    } finally {
      this.probing = false;
    }
    if (this.stopped || generation !== this.cfGeneration || !this.cfChild || this.cfRecovering) return;
    this.onReadiness(result);
  }

  private onReadiness(result: ReadinessProbeResult): void {
    const at = this.now();
    if (result.ready) {
      this.status_.readyConnections = result.readyConnections;
      this.status_.lastReadyAt = new Date(at).toISOString();
      this.notReadySince = undefined;
      this.readyOnce = true;
      if (this._active) return;
      this._active = true;
      this.status_.since = new Date(at).toISOString();
      this.status_.lastError = undefined;
      this.cfBackoff = BACKOFF_INITIAL_MS;
      this.cfClassifiedError = undefined;
      // The operator-declared hostname, so the trusted-origin check and the announcement agree on
      // the exact domain. Without it no URL is reported (Henry never scrapes one from the log line).
      this.status_.url = this.config.publicHost ? `https://${this.config.publicHost}` : undefined;
      void this.record(
        "remote.started",
        this.status_.url ? "Cloudflare tunnel connected" : "Cloudflare tunnel connected (set HENRY_PUBLIC_HOST to report its hostname)",
        { mode: "cloudflare", binary: this.status_.binary, readyConnections: result.readyConnections },
      );
      return;
    }
    const reason: TunnelLossReason = result.unreachable ? "metrics-unreachable" : "no-connections";
    this.status_.readyConnections = result.unreachable ? undefined : 0;
    this.notReadySince ??= at;
    if (this._active) {
      this._active = false;
      this.status_.lastError = `${LOSS_TEXT[reason]}; reconnecting`;
      void this.record("remote.failed", `Cloudflare tunnel lost: ${LOSS_TEXT[reason]}`, {
        mode: "cloudflare", binary: this.status_.binary, reason, restarts: this.status_.restarts,
      }, reason);
    }
    const allowed = this.readyOnce ? this.readiness.unhealthyMs : Math.max(this.readiness.startupGraceMs, this.readiness.unhealthyMs);
    if (at - this.notReadySince >= allowed) this.recover(reason);
  }

  /**
   * Kills a running-but-useless cloudflared so onExit restarts it through the usual backoff. The
   * exit is recorded here (with its reason), not again in onExit.
   */
  private recover(reason: TunnelLossReason): void {
    const child = this.cfChild;
    if (!child || this.cfRecovering || this.stopped) return;
    this.cfRecovering = reason;
    this.stopPoller();
    this._active = false;
    this.status_.lastError = `${LOSS_TEXT[reason]}; restarting cloudflared`;
    void this.record("remote.failed", `Restarting cloudflared: ${LOSS_TEXT[reason]}`, {
      mode: "cloudflare", binary: this.status_.binary, reason, restarts: this.status_.restarts,
    }, reason);
    child.kill("SIGTERM");
    // The timer seam, not `sleep`: `sleep` is the restart backoff and stays exactly that.
    this.setTimer(() => {
      if (this.cfChild === child) child.kill("SIGKILL");
    }, STOP_GRACE_MS);
  }

  private onExit(code: number | null): void {
    this.cfChild = undefined;
    this.cfMetricsPort = undefined;
    this.stopPoller();
    this._active = false;
    this.status_.readyConnections = undefined;
    if (this.cfStopping) {
      this.cfStopping = false;
      return;
    }
    if (this.cfRecovering) {
      // Already recorded by recover(); just bring a fresh one up.
      this.scheduleRestart();
      return;
    }
    const classified = this.cfClassifiedError;
    this.status_.lastError = classified ?? `cloudflared exited (code ${String(code)}); reconnecting`;
    void this.record("remote.failed", classified ?? `cloudflared exited unexpectedly (code ${String(code)})`, {
      mode: "cloudflare", binary: this.status_.binary, restarts: this.status_.restarts, reason: "exited",
    }, "exited");
    this.scheduleRestart();
  }

  private scheduleRestart(): void {
    if (this.stopped) return;
    const wait = this.cfBackoff;
    this.cfBackoff = Math.min(this.cfBackoff * 2, BACKOFF_MAX_MS);
    this.status_.restarts += 1;
    void this.sleep(wait).then(() => {
      if (this.stopped) return;
      return this.spawnCloudflared();
    });
  }
}

export function tunnelModeFromEnv(value: string | undefined): TunnelMode {
  return value === "cloudflare" ? "cloudflare" : "off";
}
