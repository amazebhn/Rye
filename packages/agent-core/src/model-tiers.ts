/**
 * Model tiers — maps each task to a low/medium/high tier, and each tier to a
 * concrete model id (explicit config, or auto-picked from the live catalog).
 *
 * A tier with a model chosen (config.toml's [models], or Settings → Models, saved in model-settings.json) is
 * used as it is and never changed by Rye. A blank tier ("Auto") is resolved at every use from the providers
 * set up now (`autoTierProvider`), so adding Copilot or the Claude harness later moves it to their models.
 * Nothing writes a resolved id back into a tier.
 */

import { autoTierProvider, getRuntimeModel } from "./config.js";
import type { ModelTask, ModelTier, Settings } from "./config.js";
import { autoSelectFastModel, autoSelectModel, autoSelectStrongModel } from "./copilot-models.js";

/** How Copilot's catalog fills each tier; tests pass their own so no catalog is fetched. */
export interface CopilotTierPicks {
  low: () => Promise<string>;
  medium: () => Promise<string>;
  high: () => Promise<string>;
}

const COPILOT_PICKS: CopilotTierPicks = { low: autoSelectFastModel, medium: autoSelectModel, high: autoSelectStrongModel };

type TierSettings = Pick<Settings, "harness" | "llm_provider" | "models" | "ollama" | "copilot" | "claude">;

/** The model an Auto tier resolves to with the providers set up now, whatever the tier is set to. */
export async function autoTierModelId(settings: TierSettings, tier: ModelTier, copilot: CopilotTierPicks = COPILOT_PICKS): Promise<string> {
  const provider = autoTierProvider(settings);
  // The Claude harness fills blank tiers ahead of any provider.
  if (provider === "claude") {
    if (tier === "low") return "haiku";
    if (tier === "high") return "opus";
    return settings.claude.model || "sonnet";
  }
  if (provider === "copilot") {
    if (tier === "medium") return settings.copilot.model || copilot.medium();
    return copilot[tier]();
  }
  return settings.ollama.model;
}

/** Concrete model id for a tier. */
export async function resolveTierModelId(settings: TierSettings, tier: ModelTier, copilot: CopilotTierPicks = COPILOT_PICKS): Promise<string> {
  const explicit = settings.models[tier].trim();
  if (explicit) return explicit;
  return autoTierModelId(settings, tier, copilot);
}

/** Concrete model id for a task, via its configured tier. */
export async function resolveTaskModelId(settings: Settings, task: ModelTask): Promise<string> {
  // A model picked in the chat UI applies to chat until the process restarts.
  const runtime = getRuntimeModel();
  if (task === "chat" && runtime) return runtime;
  return resolveTierModelId(settings, settings.models.tasks[task]);
}
