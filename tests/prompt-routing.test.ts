import test from "node:test";
import assert from "node:assert/strict";
import fs from "node:fs/promises";
import os from "node:os";
import path from "node:path";
import { HenryAgent } from "../src/agent/henry.ts";
import { loadConfig } from "../src/config.ts";
import type { ActivityLog } from "../src/activity.ts";
import type { HenryMemory } from "../src/memory/engram.ts";

test("Codex and Claude receive the same complete prompt contract for substantive work", async () => {
  const root = await fs.mkdtemp(path.join(os.tmpdir(), "henry-prompt-routing-"));
  await fs.writeFile(path.join(root, "soul.md"), "Soul contract stays present.", "utf8");
  await fs.writeFile(path.join(root, "personality.md"), "Personality stays present.", "utf8");
  const memory = { context: async () => "" } as unknown as HenryMemory;
  const activity = { record: async () => undefined } as unknown as ActivityLog;
  const agent = new HenryAgent(loadConfig(root), activity, memory);

  const claude = await agent.buildPrompt("Explain this module", "run-1", true, "claude");
  const codex = await agent.buildPrompt("Explain this module", "run-2", true, "codex");

  // This equality is intentional: model routing may choose a different Codex
  // reasoning tier, but it must never remove capabilities, safety rails, soul,
  // personality, memory, or RAG context from a substantive Codex turn.
  // The only differences are the provider-aware connector/research wording.
  assert.match(codex, /Codex exposes every enabled connector/);
  assert.doesNotMatch(claude, /Codex exposes every enabled connector|on Codex gpt-5\.6-sol/);
  assert.match(claude, /Claude exposes the MCP servers/);
  assert.match(claude, /research specialist on Claude /);
  assert.match(codex, /research specialist on Codex gpt-5\.6-sol/);
  for (const fullContractInstruction of [
    /standup status\|discover/,
    /Engineering workflow/,
    /Never send or reply to an email without Luvish's explicit approval/,
    /dashboard loopback-only/,
    /knowledge\.db.*never committed or pushed/,
    /delegate only independent investigation in parallel/,
    /Soul contract stays present/,
    /Personality stays present/,
  ]) { assert.match(codex, fullContractInstruction); assert.match(claude, fullContractInstruction); }
});

test("a Claude-primary agent routes deep-work prompts to t2 and routine ones to t1", async () => {
  const root = await fs.mkdtemp(path.join(os.tmpdir(), "henry-claude-tier-"));
  await fs.writeFile(path.join(root, "soul.md"), "Soul.", "utf8");
  await fs.writeFile(path.join(root, "personality.md"), "Persona.", "utf8");
  const memory = { context: async () => "", remember: async () => "id" } as unknown as HenryMemory;
  const activity = { record: async () => undefined } as unknown as ActivityLog;
  const config = loadConfig(root);
  config.provider = "claude";
  const agent = new HenryAgent(config, activity, memory);
  const tiers: Array<unknown> = [];
  (agent as unknown as { runner: unknown }).runner = {
    acquireSession: () => undefined,
    run: async (_prompt: string, options: { tier?: string }) => {
      tiers.push(options.tier);
      return { runId: "r", provider: "claude", response: "", exitCode: 0, durationMs: 1, events: [] };
    },
  };
  await agent.run("debug the production incident and find the root cause");
  await agent.run("summarize these meeting notes into a short paragraph for the team");
  assert.deepEqual(tiers, ["t2", "t1"]);
});
