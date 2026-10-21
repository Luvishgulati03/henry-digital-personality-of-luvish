import test from "node:test";
import assert from "node:assert/strict";
import fs from "node:fs/promises";
import os from "node:os";
import path from "node:path";
import { loadConfig } from "../src/config.ts";
import { ActivityLog } from "../src/activity.ts";
import { HenryMemory } from "../src/memory/engram.ts";

test("HenryMemory adds and recalls a memory through the real Engram database", async () => {
  const rootDir = await fs.mkdtemp(path.join(os.tmpdir(), "henry-engram-"));
  const config = loadConfig(rootDir);
  await fs.mkdir(config.dataDir, { recursive: true });
  const activity = new ActivityLog(config.activityPath);
  const memory = new HenryMemory(config, activity);

  try {
    await activity.init();
    await memory.init();

    const id = await memory.remember(
      "Luvish prefers Codex-first terminal workflows for building Henry.",
      { source: "captured/test-preferences.md", metadata: { test: true } },
    );
    const results = await memory.recall("Which terminal workflow does Luvish prefer for Henry?", 5);

    assert.ok(results.some((result) => result.id === id));
    assert.match(results.find((result) => result.id === id)?.content || "", /Codex-first/);
    assert.equal(memory.engine.stats().dbPath, config.dbPath);
    assert.equal(memory.engine.stats().count, 1);
    await fs.access(config.dbPath);
    await fs.access(path.join(config.memoryDir, "captured/test-preferences.md"));
  } finally {
    memory.close();
    await fs.rm(rootDir, { recursive: true, force: true });
  }
});

test("embedding-provider marker: a mismatch warns without self-silencing; only index --fresh advances it", async () => {
  const rootDir = await fs.mkdtemp(path.join(os.tmpdir(), "henry-engram-marker-"));
  const config = loadConfig(rootDir);
  await fs.mkdir(config.dataDir, { recursive: true });
  const activity = new ActivityLog(config.activityPath);
  const markerPath = path.join(config.dataDir, ".memory-embedding");

  const first = new HenryMemory(config, activity);
  try {
    await activity.init();
    await first.init();
    await first.remember("Marker fixture memory.", { source: "captured/marker-fixture.md" });
  } finally { first.close(); }

  // Simulate a provider migration: memories exist, marker names the OLD provider.
  await fs.writeFile(markerPath, "legacy-hash-provider", "utf8");

  const second = new HenryMemory(config, activity);
  try {
    await second.init();
    assert.equal(
      (await fs.readFile(markerPath, "utf8")).trim(), "legacy-hash-provider",
      "a mismatched marker must survive startup — overwriting it would silence the warning after one boot",
    );
    await second.index(true);
    assert.equal(
      (await fs.readFile(markerPath, "utf8")).trim(), second.engine.embedding.name,
      "a --fresh reindex re-embeds everything, so the marker advances to the active provider",
    );
  } finally {
    second.close();
    await fs.rm(rootDir, { recursive: true, force: true });
  }
});

test("each exchange has durable inferred emotion that survives a fresh Engram rebuild", async () => {
  const rootDir = await fs.mkdtemp(path.join(os.tmpdir(), "henry-emotion-"));
  const config = loadConfig(rootDir);
  const activity = new ActivityLog(config.activityPath);
  const memory = new HenryMemory(config, activity);
  try {
    await activity.init();
    await memory.init();
    const first = await memory.captureExchange("Luvish asked: I am relieved the deploy worked.\n\nHenry answered: Great.", "emotion-run-one", "claude");
    const second = await memory.captureExchange("Luvish asked: What is the build command?\n\nHenry answered: npm run build.", "emotion-run-two", "claude");
    assert.deepEqual((await memory.pendingExchangeEmotions()).map((item) => item.id).sort(), [first.id, second.id].sort());
    await memory.classifyExchange(first.id, first.source, "I am relieved the deploy worked.", {
      name: "fixture",
      complete: async () => '[{"tier":"episodic","importance":0.5,"emotion":"relief","emotionIntensity":0.7,"topic":"deploy","people":[],"summary":"The deploy worked."}]',
    });
    assert.equal(memory.engine.store.getById(first.id)?.metadata?.emotion, "relief");
    assert.equal(memory.engine.store.getById(second.id)?.metadata?.emotionStatus, "unclassified");
    assert.deepEqual((await memory.pendingExchangeEmotions()).map((item) => item.id), [second.id]);
    await memory.correctEmotion(second.id, "neutral", 0.9);
    assert.equal(memory.engine.store.getById(second.id)?.metadata?.emotionIntensity, 0);
    assert.equal(memory.engine.store.getById(second.id)?.metadata?.emotionStatus, "corrected");
    await memory.classifyExchange(second.id, second.source, "What is the build command?", {
      name: "fixture", complete: async () => '[{"emotion":"anger","emotionIntensity":1}]',
    });
    assert.equal(memory.engine.store.getById(second.id)?.metadata?.emotion, "neutral", "automatic inference must not overwrite owner correction");
    await memory.index(true);
    assert.equal(memory.engine.store.getById(first.id)?.metadata?.emotion, "relief");
    assert.equal(memory.engine.store.getById(first.id)?.metadata?.emotionIntensity, 0.7);
    assert.equal(memory.engine.store.getById(second.id)?.metadata?.emotionStatus, "corrected");
    assert.equal(memory.engine.stats().count, 2, "a rebuild must not duplicate captured exchanges");
  } finally {
    memory.close();
    await fs.rm(rootDir, { recursive: true, force: true });
  }
});

test("classifier failure preserves the exchange and leaves it explicitly unclassified", async () => {
  const rootDir = await fs.mkdtemp(path.join(os.tmpdir(), "henry-emotion-fallback-"));
  const config = loadConfig(rootDir);
  const activity = new ActivityLog(config.activityPath);
  const memory = new HenryMemory(config, activity);
  try {
    await activity.init();
    await memory.init();
    const captured = await memory.captureExchange("Luvish asked: Hi.\n\nHenry answered: Hello.", "emotion-fallback", "claude");
    await memory.classifyExchange(captured.id, captured.source, "Hi.", { name: "failing fixture", complete: async () => { throw new Error("offline"); } });
    assert.equal(memory.engine.store.getById(captured.id)?.metadata?.emotionStatus, "unclassified");
    await fs.access(path.join(config.memoryDir, captured.source));
  } finally {
    memory.close();
    await fs.rm(rootDir, { recursive: true, force: true });
  }
});
