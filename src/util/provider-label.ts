import type { HenryConfig } from "../config.ts";
import type { ProviderName } from "../types.ts";

export function providerDisplayName(provider: ProviderName): string {
  return provider === "codex" ? "Codex" : "Claude";
}

/** Human label for Luna's t1 research worker on the given provider (model-aware). */
export function researchWorkerLabel(config: Pick<HenryConfig, "provider" | "codexModel" | "claudeModel">, provider: ProviderName = config.provider): string {
  if (provider === "codex") return `Codex ${config.codexModel || "gpt-5.6-sol"} · low reasoning`;
  return `Claude ${config.claudeModel || "default model"}`;
}
