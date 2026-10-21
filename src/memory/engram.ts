import fs from "node:fs/promises";
import { mkdirSync } from "node:fs";
import path from "node:path";
import { Engram, isKnownEmotion, tagMemories } from "engram-memory";
import type { GraphExport, RecallResult, LLMProvider } from "engram-memory";
import type { HenryConfig } from "../config.ts";
import type { ActivityLog } from "../activity.ts";
import { LocalEmbeddingProvider } from "../embeddings.ts";
import { hashQuery, planContextInjection, recordRecallEvent, recordRecallTrace } from "../metrics/recall-metrics.ts";

export class HenryMemory {
  readonly engine: Engram;
  private readonly embeddingMarkerPath: string;

  /** The Markdown file is authoritative. Classification only changes metadata, never the exchange. */
  async captureExchange(content: string, runId: string, provider: string): Promise<{ id: string; source: string }> {
    const now = new Date();
    const source = `captured/${now.toISOString().slice(0, 10)}/${runId}.md`;
    const absolute = path.join(this.config.memoryDir, source);
    await fs.mkdir(path.dirname(absolute), { recursive: true, mode: 0o700 });
    const metadata = { runId, provider, emotion: "neutral", emotionIntensity: 0, emotionStatus: "unclassified" };
    const frontmatter = ["---", `title: ${JSON.stringify(content.slice(0, 80))}`, `created_at: ${now.toISOString()}`,
      "tier: episodic", "importance: 5", ...Object.entries(metadata).map(([key, value]) => `${key}: ${JSON.stringify(value)}`), "---", ""].join("\n");
    await fs.writeFile(absolute, `${frontmatter}${content.trim()}\n`, { encoding: "utf8", flag: "wx", mode: 0o600 });
    // Match Engram's directory-ingest id, preventing a duplicate on restart/reindex.
    const id = source.toLowerCase().replace(/\.[a-z0-9]+$/i, "").replace(/[^a-z0-9]+/g, "-").replace(/^-+|-+$/g, "").slice(0, 120);
    await this.engine.add({ id, content: content.trim(), source, tier: "episodic", importance: 5,
      metadata: { ...metadata, _file: source, _chunkIndex: 0, _chunkStrategy: "file" }, createdAt: now.getTime() });
    await this.activity.record("memory.saved", `Saved memory ${id}`, { id, source });
    return { id, source };
  }

  async classifyExchange(id: string, source: string, userText: string, llm: LLMProvider): Promise<void> {
    const [tags] = await tagMemories(llm, [userText], { agentName: "Henry" });
    if (!tags || tags.llmFailed) return;
    const emotion = isKnownEmotion(tags.emotion) ? tags.emotion : "neutral";
    const intensity = emotion === "neutral" ? 0 : Math.max(0, Math.min(1, tags.emotionIntensity));
    await this.writeEmotion(id, source, emotion, intensity, "inferred");
  }

  async correctEmotion(id: string, emotion: string, intensity: number): Promise<void> {
    const memory = this.engine.store.getById(id);
    if (!memory?.source?.startsWith("captured/") || !memory.source.endsWith(".md")) throw new Error("Only captured exchanges can be corrected by id.");
    const normalized = emotion.trim().toLowerCase();
    if (!isKnownEmotion(normalized)) throw new Error(`Unknown emotion: ${emotion}`);
    if (!Number.isFinite(intensity) || intensity < 0 || intensity > 1) throw new Error("Intensity must be between 0 and 1.");
    await this.writeEmotion(id, memory.source, normalized, normalized === "neutral" ? 0 : intensity, "corrected");
  }

  private async writeEmotion(id: string, source: string, emotion: string, intensity: number, status: "inferred" | "corrected"): Promise<void> {
    const absolute = path.resolve(this.config.memoryDir, source);
    if (!absolute.startsWith(`${path.resolve(this.config.capturedMemoryDir)}${path.sep}`)) throw new Error("Emotion source must stay inside captured memory.");
    const original = await fs.readFile(absolute, "utf8");
    if (!/^emotionStatus: /m.test(original)) throw new Error(`Cannot annotate missing emotion fields in ${source}`);
    if (status === "inferred" && /^emotionStatus: "corrected"$/m.test(original)) return;
    const updated = original.replace(/^emotion:.*$/m, `emotion: ${JSON.stringify(emotion)}`)
      .replace(/^emotionIntensity:.*$/m, `emotionIntensity: ${intensity}`)
      .replace(/^emotionStatus:.*$/m, `emotionStatus: ${JSON.stringify(status)}`);
    const temporary = `${absolute}.tmp-${process.pid}-${Math.random().toString(36).slice(2)}`;
    await fs.writeFile(temporary, updated, { encoding: "utf8", mode: 0o600 });
    await fs.rename(temporary, absolute);
    const existing = this.engine.store.getById(id);
    if (existing) this.engine.store.updateMetadata([{ id, metadata: { ...(existing.metadata ?? {}), emotion, emotionIntensity: intensity, emotionStatus: status }, tier: existing.tier, importance: existing.importance }]);
  }

  /** Files with an unfinished tag are the restart-safe queue; old daily archives are untouched. */
  async pendingExchangeEmotions(limit = 8): Promise<Array<{ id: string; source: string; userText: string }>> {
    const root = this.config.capturedMemoryDir;
    const pending: Array<{ id: string; source: string; userText: string }> = [];
    const dirs = (await fs.readdir(root, { withFileTypes: true }).catch(() => [])).filter((entry) => entry.isDirectory()).sort((a, b) => b.name.localeCompare(a.name));
    for (const dir of dirs) {
      for (const file of await fs.readdir(path.join(root, dir.name)).catch(() => [])) {
        if (!file.endsWith(".md")) continue;
        const source = `captured/${dir.name}/${file}`;
        const content = await fs.readFile(path.join(root, dir.name, file), "utf8").catch(() => "");
        if (!/^emotionStatus: "unclassified"$/m.test(content)) continue;
        const userText = /Luvish asked: ([\s\S]*?)\n\nHenry answered:/.exec(content)?.[1]?.trim();
        if (!userText) continue;
        const id = source.toLowerCase().replace(/\.[a-z0-9]+$/i, "").replace(/[^a-z0-9]+/g, "-").replace(/^-+|-+$/g, "").slice(0, 120);
        pending.push({ id, source, userText });
        if (pending.length >= limit) return pending;
      }
    }
    return pending;
  }

  constructor(private readonly config: HenryConfig, private readonly activity: ActivityLog) {
    mkdirSync(config.dataDir, { recursive: true, mode: 0o700 });
    this.engine = new Engram({ dbPath: config.dbPath, defaultK: 8, embedding: new LocalEmbeddingProvider() });
    this.embeddingMarkerPath = path.join(config.dataDir, ".memory-embedding");
  }

  async init(): Promise<void> {
    await fs.mkdir(this.config.memoryDir, { recursive: true, mode: 0o700 });
    await fs.mkdir(this.config.capturedMemoryDir, { recursive: true, mode: 0o700 });
    await fs.mkdir(this.config.dataDir, { recursive: true, mode: 0o700 });
    await fs.chmod(this.config.dataDir, 0o700).catch(() => undefined);
    await this.engine.indexDirectory(this.config.memoryDir, { incremental: true });
    await fs.chmod(this.config.dbPath, 0o600).catch(() => undefined);
    await fs.chmod(`${this.config.dbPath}-wal`, 0o600).catch(() => undefined);
    await fs.chmod(`${this.config.dbPath}-shm`, 0o600).catch(() => undefined);
    await this.checkEmbeddingProviderMarker();
  }

  /**
   * Migration note: personal memory moved from Engram's default offline hashing
   * embedder to the local bge-small-en-v1.5 model. Vectors from the two
   * providers live in different spaces and are never comparable, but
   * engram-memory (as of node_modules/engram-memory/dist/engram.d.ts) doesn't
   * expose an aggregate "does the stored index match the active provider"
   * check — StoreStats/IndexResult report counts and the current run's model,
   * not what's already on disk. MemoryRecord.embeddingModel IS stored
   * per-row, so a future engram-memory release could add a real mismatch
   * check; until then this is a one-time manual step: after upgrading the
   * provider, run `henry memory index --fresh` once to wipe and re-embed
   * data/engram.db with the new model. We track the last-known-active
   * provider ourselves via a marker file (data/.memory-embedding) and warn
   * at startup if memories exist but were indexed under a different provider.
   */
  private async checkEmbeddingProviderMarker(): Promise<void> {
    const currentProvider = this.engine.embedding.name;
    const stats = this.engine.stats();
    const previous = await fs.readFile(this.embeddingMarkerPath, "utf8").catch(() => null);
    if (stats.count > 0 && previous !== null && previous.trim() !== currentProvider) {
      console.warn(
        `Henry memory: embedding provider changed (was "${previous.trim()}", now "${currentProvider}"). ` +
        `Existing vectors in ${this.config.dbPath} were embedded with the old provider and won't recall well ` +
        `against new queries. Run \`henry memory index --fresh\` once to re-embed.`,
      );
      // Keep the OLD marker on mismatch: overwriting it here would self-silence
      // this warning after a single startup while the stale vectors are still on
      // disk. The marker only advances when `memory index --fresh` actually
      // re-embeds everything (see index()).
      return;
    }
    await this.writeEmbeddingMarker(currentProvider);
  }

  private async writeEmbeddingMarker(provider: string): Promise<void> {
    await fs.writeFile(this.embeddingMarkerPath, provider, "utf8").catch(() => undefined);
    await fs.chmod(this.embeddingMarkerPath, 0o600).catch(() => undefined);
  }

  async recall(query: string, k = 8): Promise<RecallResult[]> {
    const startedAt = Date.now();
    const base = { ts: new Date().toISOString(), store: "personal" as const, queryHash: hashQuery(query), k };
    const results = await this.engine.recall(query, { k, associative: true, markUsed: true, reinforce: true })
      .catch((error) => {
        recordRecallEvent(this.config, { ...base, results: 0, topScore: null, latencyMs: Date.now() - startedAt, engineError: error instanceof Error ? error.message : String(error) });
        throw error;
      });
    recordRecallEvent(this.config, { ...base, results: results.length, topScore: results[0]?.score ?? null, latencyMs: Date.now() - startedAt });
    await this.activity.record("memory.recalled", `Recalled ${results.length} memories`, { query, results: results.map((r) => ({ id: r.id, why: r.why })) });
    return results;
  }

  /**
   * Budgeted context injection (latency §11.5 #3 / memory plan #5). The unbudgeted
   * version injected full memory bodies — a live turn measured promptChars 67k from
   * 8 memories. Rules: drop weak hits (score floor) instead of padding to k, cap each
   * memory's excerpt, cap the whole block. Distractor memories actively hurt recall
   * quality (LongMemEval), so lean is correct as well as fast.
   *
   * Both drops are invisible from the outside — the caller only ever sees the surviving
   * block — so this is also where the recall trace is written: planContextInjection builds
   * the block and classifies every returned memory used/below-threshold/truncated in the
   * same pass, and recordRecallTrace files that (ids/scores/why/source only, never content
   * or the raw query) fire-and-forget. A trace failure can never fail or slow this call.
   */
  async context(query: string, k = 8, options: { charBudget?: number; perMemoryChars?: number; minScore?: number } = {}): Promise<string> {
    const budget = {
      charBudget: options.charBudget ?? 4000,
      perMemoryChars: options.perMemoryChars ?? 700,
      minScore: options.minScore ?? 0.015,
    };
    const startedAt = Date.now();
    const results = await this.recall(query, k);
    const plan = planContextInjection(results, budget);
    recordRecallTrace(this.config, {
      ts: new Date().toISOString(), store: "personal", queryHash: hashQuery(query), k, ...budget,
      latencyMs: Date.now() - startedAt, returned: results.length, used: plan.usedCount,
      charsUsed: plan.charsUsed, memories: plan.memories,
    });
    return plan.text;
  }

  async remember(content: string, input: { source?: string; tier?: string; importance?: number; metadata?: Record<string, unknown> } = {}): Promise<string> {
    const now = new Date();
    const fileName = `${now.toISOString().replace(/[:.]/g, "-")}-${content.slice(0, 32).replace(/[^a-zA-Z0-9]+/g, "-").toLowerCase() || "memory"}.md`;
    const source = input.source || path.join("captured", fileName);
    const absolute = path.join(this.config.memoryDir, source);
    await fs.mkdir(path.dirname(absolute), { recursive: true });
    const frontmatter = [
      "---", `title: ${JSON.stringify(content.slice(0, 80))}`, `created: ${now.toISOString()}`,
      `tier: ${input.tier || "episodic"}`, `importance: ${input.importance ?? 6}`, "---", "",
    ].join("\n");
    let exists = false;
    try { await fs.access(absolute); exists = true; } catch { exists = false; }
    if (exists) {
      await fs.appendFile(absolute, `\n## ${now.toISOString()}\n\n${content.trim()}\n`, "utf8");
    } else {
      await fs.writeFile(absolute, `${frontmatter}${content.trim()}\n`, "utf8");
    }
    const id = await this.engine.add({
      content: content.trim(), source, tier: input.tier || "episodic",
      importance: input.importance ?? 6, metadata: input.metadata || null,
    });
    await this.activity.record("memory.saved", `Saved memory ${id}`, { id, source, content: content.slice(0, 240) });
    return id;
  }

  async index(fresh = false): Promise<unknown> {
    const result = await this.engine.indexDirectory(this.config.memoryDir, { incremental: !fresh, fresh });
    // A --fresh reindex wipes and re-embeds everything under the active provider —
    // the one moment a mismatched marker may legitimately advance.
    if (fresh) await this.writeEmbeddingMarker(this.engine.embedding.name);
    await this.activity.record("memory.saved", `Indexed memory directory (${result.memories} memories)`, { result });
    return result;
  }

  graph(): GraphExport { return this.engine.graphExport(); }

  async dream(): Promise<unknown> {
    const result = this.engine.dream({ consolidate: false });
    await this.activity.record("workflow.completed", "Engram dream completed", { result });
    return result;
  }

  close(): void { this.engine.close(); }
}
