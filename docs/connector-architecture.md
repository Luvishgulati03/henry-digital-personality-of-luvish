# Connector architecture

Henry's provider runs inherit MCP servers and connectors from each CLI's own host configuration (Claude Code: `~/.claude.json` / `.mcp.json` and claude.ai connectors; Codex: `~/.codex/config.toml` and Codex apps). Adding and authenticating a connector there makes its tools available to Henry's runs without copying credentials into Henry or building a sub-agent.

A connector that Henry's automated workflows depend on can instead be **Henry-owned**: Henry generates a Claude `--mcp-config` file at runtime in its git-ignored data dir (mode 0600, launch command only, no secrets) and passes it to the runs that need it. Gmail works this way on Claude, the primary provider (`docs/modules/gmail.md`); Codex's own Gmail connector is an optional failover.

## Routing rule

1. Use a matching connector directly when its tool is available.
2. Use local code for deterministic state, validation, approvals, retries, and side effects that must be audited.
3. Use browser automation only when no semantic connector or API exists.
4. Add a skill only when the model needs a repeatable procedure, domain-specific interpretation, or safety policy. A skill does not provide connectivity.
5. Add a dedicated service adapter when a workflow must run without an agent, needs guaranteed low latency, or requires deterministic pagination and retry behavior.

## Reliability contract for automated connector workflows

- Name the required connector in the prompt and forbid accidental shell/browser fallbacks.
- Use read-only provider mode for retrieval and classification.
- Require a JSON schema for machine-consumed output. Never depend on prose delimiters.
- Parse only the provider's final answer (Codex's final agent message, Claude's `result` event); tool commentary is not workflow output.
- Prove a connector headlessly before routing work to it: a Claude run's `system/init` event lists its MCP servers and tools, and `henry provider check` records that proof in `data/provider-capabilities.json`. An unproven connector fails closed.
- Give each run an exact tool allowlist/denylist from the proven tool names, and deny every delivering tool on every run that is not an approved-send executor (static fallback names when the cache is empty).
- Validate and persist in application code. Fail closed before advancing cursors.
- Use honest placeholders for absent source metadata when the event itself remains valid.
- Keep a bounded provider envelope as a hung-process safety rail. It is not a polling schedule.
- Record duration, first-event latency, failure class, and connector role in activity logs.
- Never let connector availability weaken outbound approval requirements.

## Adding a connector

1. Add or enable it through the provider CLI (`claude mcp add` or a claude.ai connector; `codex mcp add`, a plugin, or the Codex settings UI), or, for a connector a workflow depends on, register it in a Henry-owned `--mcp-config` the way `src/providers/capabilities.ts` does for Gmail.
2. Authenticate it when required and confirm a headless run sees it as connected (`claude -p` init event, `henry provider check`); interactive `/mcp` status alone is not proof.
3. Restart long-lived Henry processes so their next provider child receives the updated host configuration.
4. Ask Henry for a read-only smoke test.
5. For recurring automation, add an explicit connector prompt, output schema, validation tests, and fail-closed cursor behavior.

## Main brain versus skills

The main brain can discover and call newly connected tools on ordinary natural-language requests. No sub-agent skill is required just to read from Google Drive, Gmail, Figma, or another connected service. Add a skill when “use the tool” is insufficient, such as resume-grounded job replies, a finance workbook workflow, or a company-specific publishing process. For high-risk mutations, keep authorization and execution in application code even when the connector can technically perform the action.
