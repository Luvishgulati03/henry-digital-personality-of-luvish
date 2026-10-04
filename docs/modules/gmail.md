# Gmail

Henry reads, drafts, and (after explicit approval) sends Gmail through the provider CLIs it
already runs. Claude Code is the primary path; Codex is an optional failover. Henry itself
holds no Google credentials, token files, or OAuth client.

## Claude (primary)

Claude reaches Gmail through a **Henry-owned MCP config**. For every Gmail run on Claude,
Henry writes `<data dir>/claude-gmail-mcp.json` (mode 0600, git-ignored) and passes it with
`--mcp-config <path> --strict-mcp-config`, so the run sees exactly this server and none of the
operator's other MCP servers. It registers one stdio server named `gmail` that launches the local
Gmail MCP server:

```json
{ "mcpServers": { "gmail": { "type": "stdio", "command": "npx", "args": ["@gongrzhe/server-gmail-autoauth-mcp"] } } }
```

The file holds only that launch command. The server reads its own OAuth files from the owner's
home directory (`~/.gmail-mcp/gcp-oauth.keys.json` and `~/.gmail-mcp/credentials.json`), so no
secret is ever copied into Henry's data dir. Henry never runs `claude mcp add` and never edits
the Claude or Codex CLI configuration.

### Setup

1. Complete the Gmail MCP server's own OAuth setup once: create a Google Cloud OAuth client
   (Desktop app, Gmail API enabled), save its key file as `~/.gmail-mcp/gcp-oauth.keys.json`,
   then run `npx @gongrzhe/server-gmail-autoauth-mcp auth` and sign in. Never commit either file.
2. Run `henry provider check`. It runs one cheap, headless, read-only Claude probe with the
   Henry-owned config and records the server status and tool names in
   `<data dir>/provider-capabilities.json`.
3. Expect `"gmailReady": true`, `"gmailServer": "gmail"`, and `gmailTools` listing
   `mcp__gmail__*` names. `"gmailSendReady": true` means an approved send can run on Claude.
4. Run `henry gmail inbox --limit 3` as a read-only check.

The probe runs under `--permission-mode dontAsk` with no Gmail tool on its allowlist: it can see
the tools but cannot call one. If the server cannot start (for example, the OAuth key file is
missing), the probe records `failed` and every Gmail run on Claude fails closed with that reason.

## Access levels

Each Claude Gmail run gets an exact tool allowlist/denylist computed from the probed tool names
(`src/providers/capabilities.ts`):

| Access | Who | Gmail tools allowed |
| --- | --- | --- |
| `read` | inbox reads, mailwatch, job-alert sync (read-only runs) | read/search only — nothing that sends, drafts, labels, filters, moves, deletes, or downloads |
| `draft` | draft replies and other writable Gmail runs | read tools plus draft creation |
| `send` | only the approved-send executor (role `gmail-approved-send`) | read tools plus the plain send tool; it runs under `dontAsk` with no shell or edit tools |

Every Claude run that is not the approved-send executor — chat, voice, scheduled, writable,
read-only, drafting — is denied every delivering Gmail tool (send, reply, forward, filters that
could forward). The deny list uses the probed names plus a static fallback list, so an empty or
stale capability cache still denies the known send tools. A voice turn never gets `send` access,
even with the send role.

## Codex (optional failover)

When Codex is installed and signed in, its own configured Gmail connector can serve reads and
drafts if Claude is out of quota or unavailable. Codex's connector is assumed present; Claude's
must be proven by the headless probe. A Gmail run never lands on a CLI that cannot prove Gmail
access, so a model without the tool cannot answer "no matching mail" and be believed.

## Approved sends

- A requested send first creates a `gmail.send` approval with the exact content.
- The connector receives the send instruction only after that exact approval is explicitly
  approved **and** atomically claimed for execution (`src/approval/*`, `assertOutboundExecutionClaim`).
- The send is hard-pinned to the configured primary provider (`henry provider <name>`). It never
  fails over: if that provider cannot prove a usable send tool, the send fails closed.
- Voice turns (`HENRY_VOICE_TURN=1`) and public turns refuse every approval, claim, and send path.

## Boundaries

- Inbox reads are schema-bound and must not alter read state, labels, or drafts.
- Drafting is allowed. Drafting is not sending.
- Ordinary chat, mailwatch, and drafting must never ask the connector to send, reply, forward,
  or modify mailbox state.

```bash
henry provider check
henry gmail inbox --limit 10
henry gmail draft --to person@example.com --subject "Subject" --body "Body"
henry gmail draftreplies --limit 5
henry approve list
```

Approving and executing remain separate. If the connector is unavailable or its response is
malformed, the operation fails closed. Henry never falls back to browser automation.
