# Zero-code capabilities: MCP tools via the provider CLIs

**You are Claude Code, Codex, or another coding agent, reading this inside
Henry's repo.** There is no Henry source file to configure here — this
capability comes for free from the provider CLIs Henry already shells out to
(`src/providers/runner.ts`). Your job, if asked to "give Henry access to X,"
is to check whether an MCP server for X already exists before writing a new
`src/integrations/*.ts` module from scratch.

## 1. How it works

Every Henry action ultimately runs as a subprocess of the provider's own CLI:

```
codex exec --json --ephemeral --sandbox <read-only|danger-full-access> -c approval_policy="never" ... <prompt>
claude -p --model <model> <prompt> --dangerously-skip-permissions
```

(see `codexArgs`/`claudeArgs` in `src/providers/runner.ts`). Both CLIs read
their **own**, independent MCP server configuration — not anything Henry's
TypeScript code knows about — the moment they start. So:

- `claude mcp add <name> [-- <command> ...]` (project- or user-scoped) makes
  that server's tools available to **every** subsequent `claude -p` call
  Henry makes, with zero code changes in this repo.
- Connectors enabled in a claude.ai account (Settings → Connectors — Gmail,
  Google Calendar, Google Drive, Notion, Salesforce, Slack, etc.) are also
  available automatically to `claude -p`, because that CLI call authenticates
  as the logged-in account.
- Codex has the equivalent surface: `codex mcp add <name> -- <command> ...`
  (or `--url <URL>` for a hosted HTTP server), confirmed via `codex mcp
  --help` / `codex mcp add --help` on this machine.

Nothing in `src/providers/runner.ts` needs to change — `buildProviderArgs()`
just passes the prompt through; the MCP tool surface is a property of the
CLI's own config (`~/.claude.json` / `.mcp.json` for Claude,
`~/.codex/config.toml` for Codex).

One exception is Henry-owned: **Gmail on Claude**. Henry's Gmail workflows
depend on it, so Henry generates its own `--mcp-config` file at runtime
(`<data dir>/claude-gmail-mcp.json`, mode 0600, launch command only) and
passes it, strictly (`--strict-mcp-config`), to every `connector: "gmail"`
Claude run (RunOptions `mcpConfigPath`). It never edits the CLI's own config.

## 2. Three concrete examples

```bash
# Gmail — Henry-owned, no CLI command needed. Henry passes its generated
# --mcp-config (the local @gongrzhe/server-gmail-autoauth-mcp server, using that
# server's own OAuth files in the owner's home directory) to Claude Gmail runs, and
# `henry provider check` proves the mcp__gmail__* tools headlessly. A claude.ai Gmail
# connector usually reports needs-auth in headless `claude -p`, so Henry does not rely
# on it. Codex's own Gmail connector is an optional failover. See docs/modules/gmail.md.

# Calendar — via a claude.ai connector (no CLI flag needed):
# claude.ai -> Settings -> Connectors -> enable "Google Calendar"
# any subsequent `claude -p "what's on my calendar tomorrow?"` can use it directly.

# Web search — a stdio MCP server, project-scoped:
claude mcp add web-search -e BRAVE_API_KEY=xxx -- npx -y @modelcontextprotocol/server-brave-search
codex  mcp add web-search --env BRAVE_API_KEY=xxx -- npx -y @modelcontextprotocol/server-brave-search

# Database (read access to Postgres) — a stdio MCP server:
claude mcp add db -- npx -y @modelcontextprotocol/server-postgres "postgresql://user:pass@host/db"
codex  mcp add db -- npx -y @modelcontextprotocol/server-postgres "postgresql://user:pass@host/db"
```

Package names above are illustrative reference servers — check npm/the MCP
server registry for the currently maintained equivalent before installing.
`claude mcp add --transport http <name> <url>` is the shape for a hosted HTTP
MCP server instead of a local stdio one (e.g. `https://mcp.exa.ai/mcp` for
hosted web search); Codex's equivalent is `codex mcp add <name> --url <url>`.

## 3. The caveat that matters most

MCP tools ride the **provider session**, not Henry's approval gate
(`src/guardrails.ts` / `ApprovalStore`). `assertOutboundExecutionClaim()` only
wraps Henry's own hand-written integrations — `GmailService.sendApproved()`,
`JobApplicationService.submitApproved()`, `PullRequestReviewer.postApproved()`.
An MCP tool call happens *inside* the `claude -p`/`codex exec` subprocess,
before any of that TypeScript code runs — Henry's runtime has no visibility
into it and no chance to intercept it.

Two amplifying facts from the actual code:

- Both CLIs run with approval prompts fully disabled
  (`approval_policy="never"` for Codex, `--dangerously-skip-permissions` for
  Claude) — that's deliberate, so Henry's own free-form turns don't stall on
  a human prompt, but it means an outbound-capable MCP tool fires
  immediately, with no confirmation step at all.
- Read-only calls are restricted on both CLIs. Codex's `readOnly` maps to
  `--sandbox read-only`; Claude's maps to `--permission-mode dontAsk` with a
  read-tool allowlist (`Read,Grep,Glob,WebSearch,WebFetch`) and the write
  tools denied, so an MCP tool is unavailable there unless Henry adds it by
  name (only the Gmail read tools, via `src/providers/capabilities.ts`).
  **Writable** Claude calls still run with `--dangerously-skip-permissions`,
  so a write-capable MCP tool connected to Claude is live on every writable
  Henry call that reaches it — except Gmail delivery: every Claude run other
  than the approved-send executor carries `--disallowedTools` with the probed
  Gmail send/reply/forward/filter tools plus a static fallback list. Only the
  `gmail-approved-send` role, after an approved and claimed `gmail.send`
  item, gets the send tool, under `dontAsk` with an exact allowlist.

**Rule of thumb**: connect read-only MCP tools freely (calendar lookup, web
search, read-only DB queries). For anything that sends, posts, writes, or
pays — prefer wiring it as a proper Henry module with an `approvalKinds` +
executor pair (see `docs/architecture.md` §2) instead of an MCP tool, so it
goes through `ApprovalStore.claimForExecution()` like gmail/jobs/pr-review do.

## 4. Verify

```bash
claude mcp list      # confirm the server shows as connected, not "⏸ Pending approval"
codex mcp list        # same, for Codex
npx tsx src/cli.ts ask "what MCP tools do you currently have access to?"
# the response should name the tool if the CLI wired it in correctly
```

## 5. Remove

```bash
claude mcp remove <name>
codex mcp remove <name>
```

For a claude.ai connector: disable it in claude.ai → Settings → Connectors —
that revokes access from every future `claude -p` call immediately, no local
config to clean up.
