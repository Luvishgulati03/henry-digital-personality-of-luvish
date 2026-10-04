import test from "node:test";
import assert from "node:assert/strict";
import fs from "node:fs/promises";
import os from "node:os";
import path from "node:path";
import { loadConfig } from "../src/config.ts";
import { ActivityLog } from "../src/activity.ts";
import { ApprovalStore } from "../src/approval/store.ts";
import { GmailService } from "../src/integrations/gmail.ts";
import type { ProviderRunner } from "../src/providers/runner.ts";
import type { ProviderName, RunResult } from "../src/types.ts";

delete process.env.HENRY_VOICE_TURN;
delete process.env.HENRY_PUBLIC_TURN;

function result(response: string, provider: ProviderName): RunResult {
  return { provider, response, exitCode: 0, runId: "test", durationMs: 1, limited: false, events: [] };
}

async function setup(responses: string[], primary: ProviderName = "codex") {
  const rootDir = await fs.mkdtemp(path.join(os.tmpdir(), "henry-gmail-service-"));
  const config = loadConfig(rootDir);
  const activity = new ActivityLog(config.activityPath);
  await activity.init();
  const approvals = new ApprovalStore(config.approvalsPath);
  await approvals.init();
  const calls: Array<{ prompt: string; options: unknown }> = [];
  const runner = {
    primaryProvider: () => primary,
    run: async (prompt: string, options: { provider?: ProviderName }) => {
      calls.push({ prompt, options });
      return result(responses.shift() || "", options.provider ?? primary);
    },
  } as unknown as ProviderRunner;
  return { activity, approvals, calls, service: new GmailService(activity, approvals, runner) };
}

test("inbox uses the primary provider's Gmail connector read-only (soft pin)", async () => {
  const payload = { messages: [{
    id: "gmail-id", threadId: "thread-id", messageId: "<message@example.com>", references: "<root@example.com>",
    from: "Jane <jane@example.com>", to: "me@example.com", subject: "Contract review",
    date: "Mon, 1 Sep 2026 10:00:00 +0000", snippet: "Snippet", body: "Hello",
  }] };
  const { service, calls } = await setup([JSON.stringify(payload)]);
  assert.deepEqual(await service.inbox(1), payload.messages);
  assert.match(calls[0]!.prompt, /configured Gmail connector directly/);
  assert.equal((calls[0]!.options as { provider: string }).provider, "codex");
  assert.equal((calls[0]!.options as { pin: string }).pin, "soft");
  assert.equal((calls[0]!.options as { readOnly: boolean }).readOnly, true);
  assert.equal((calls[0]!.options as { role: string }).role, "gmail-inbox");
});

test("connector send receives exact content only after an explicit claim", async () => {
  const { service, approvals, calls } = await setup([JSON.stringify({ sent: true, messageId: "sent-id", error: null })]);
  const item = await service.queueEmail({
    to: "jane@example.com", subject: "Contract review", body: "Thanks",
    threadId: "thread-id", inReplyTo: "parent@example.com", references: "<root@example.com>",
  });
  await assert.rejects(() => service.sendApproved(item), /requires Luvish's explicit approval/);
  assert.equal(calls.length, 0);
  await approvals.setStatus(item.id, "approved");
  const executing = await approvals.claimForExecution(item.id);
  assert.equal(await service.sendApproved(executing), "sent-id");
  assert.equal(calls.length, 1);
  assert.match(calls[0]!.prompt, /SEND exactly one email/);
  assert.match(calls[0]!.prompt, /jane@example\.com/);
  assert.equal((calls[0]!.options as { provider: string }).provider, "codex");
  assert.equal((calls[0]!.options as { readOnly: boolean }).readOnly, false);
  assert.equal((calls[0]!.options as { role: string }).role, "gmail-approved-send");
});

test("an approved send follows the primary provider (Claude) with a hard pin", async () => {
  const { service, approvals, calls, activity } = await setup([JSON.stringify({ sent: true, messageId: null, error: null })], "claude");
  const item = await service.queueEmail({ to: "jane@example.com", subject: "Hi", body: "Thanks" });
  await approvals.setStatus(item.id, "approved");
  const id = await service.sendApproved(await approvals.claimForExecution(item.id));
  assert.equal(id, "sent-via-claude-connector");
  const options = calls[0]!.options as { provider: string; pin: string; connector: string; role: string; readOnly: boolean };
  assert.deepEqual(
    { provider: options.provider, pin: options.pin, connector: options.connector, role: options.role, readOnly: options.readOnly },
    { provider: "claude", pin: "hard", connector: "gmail", role: "gmail-approved-send", readOnly: false },
  );
  const executed = (await activity.list(20)).find((event) => event.kind === "approval.executed");
  assert.equal(executed?.metadata?.connector, "claude");
});

test("the approval gate is unchanged: pending, approved-but-unclaimed, and voice-turn sends never reach the connector", async () => {
  const { service, approvals, calls } = await setup([], "claude");
  const item = await service.queueEmail({ to: "jane@example.com", subject: "Hi", body: "Thanks" });
  await assert.rejects(() => service.sendApproved(item), /explicit approval/);
  const approved = await approvals.setStatus(item.id, "approved");
  await assert.rejects(() => service.sendApproved(approved), /explicit approval/, "approval alone is not a claim");
  const executing = await approvals.claimForExecution(item.id);
  process.env.HENRY_VOICE_TURN = "1";
  try {
    await assert.rejects(() => service.sendApproved(executing));
  } finally {
    delete process.env.HENRY_VOICE_TURN;
  }
  assert.equal(calls.length, 0);
});
