/**
 * The creator prompts the benchmark compares: the agent editor's `system_prompt_suffix` (@rye/shared
 * AGENT_AI_SYSTEM_SUFFIX, what the web app sends today) and variants of it.
 *
 * A variant keeps the suffix's mechanics word for word (create with save_agent_tool, don't dump the instructions as
 * chat, one confirming sentence, don't ask for confirmation) and changes only how the agent's instructions should be
 * written: rule 2's "rich Markdown instructions" points at a WRITING THE INSTRUCTIONS section holding the variant's
 * guidance. Hand-written guidance is in variants/<name>.md; the optimizer's (optimizer.ts) is kept in the report.
 */

import { readdirSync, readFileSync } from "node:fs";
import { join } from "node:path";
import { AGENT_AI_RICH_SUFFIX, AGENT_AI_SYSTEM_SUFFIX, AGENT_INSTRUCTIONS_DIRECT, agentCreatorPrompt } from "@rye/shared";

export interface Variant {
  name: string;
  origin: "baseline" | "hand" | "optimizer";
  /** The WRITING THE INSTRUCTIONS section; null for the baseline, which has none. */
  guidance: string | null;
  /** The whole suffix sent as `system_prompt_suffix`. */
  text: string;
  /** Optimizer variants: the round that made it. */
  round?: number;
}

export const VARIANTS_DIR = join(import.meta.dir, "variants");

/** The agent editor's suffix with `guidance` as how to write the instructions (@rye/shared's builder). */
export function creatorPrompt(guidance: string): string {
  return agentCreatorPrompt(guidance);
}

/** Hand-written variants on disk (variants/*.md), by name. */
export function handVariantNames(): string[] {
  return readdirSync(VARIANTS_DIR)
    .filter((f) => f.endsWith(".md"))
    .map((f) => f.slice(0, -3))
    .sort();
}

/** What the web app sends today: since 2026-12-13 the "direct" guidance (the same text as the direct variant). */
export function baselineVariant(): Variant {
  return { name: "baseline", origin: "baseline", guidance: AGENT_INSTRUCTIONS_DIRECT, text: AGENT_AI_SYSTEM_SUFFIX };
}

/** The app's suffix before 2026-12-13 ("rich Markdown instructions", no guidance), to compare against. */
export function richVariant(): Variant {
  return { name: "rich", origin: "baseline", guidance: null, text: AGENT_AI_RICH_SUFFIX };
}

/** "baseline", "rich" or a hand-written variant's name. */
export function loadVariant(name: string): Variant {
  if (name === "baseline") return baselineVariant();
  if (name === "rich") return richVariant();
  if (!/^[\w-]+$/.test(name) || !handVariantNames().includes(name)) throw new Error(`Unknown variant "${name}": baseline, rich or one of ${handVariantNames().join(", ")}`);
  const guidance = readFileSync(join(VARIANTS_DIR, `${name}.md`), "utf8").trim();
  return { name, origin: "hand", guidance, text: creatorPrompt(guidance) };
}

export function optimizerVariant(round: number, guidance: string): Variant {
  return { name: `opt-${round}`, origin: "optimizer", guidance: guidance.trim(), text: creatorPrompt(guidance), round };
}
