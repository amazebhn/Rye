/**
 * Ollama decision backend — Clef and other decision models served by Ollama's
 * Jev/SystemOne-compatible `/v1/systemone` endpoint (Ollama 0.35.1+).
 */

import type { Settings } from "../config.js";
import { helperSkipReason, keepAliveFor, noteHelperModel, ollamaResidency, trackOllamaCall } from "../ollama/residency.js";
import { systemOneDecide } from "./clef.js";
import type { Answers, DecideOptions, Questions } from "./types.js";

// Kept loaded for `[ollama] decision_keep_alive` after each call (30 minutes by default; the other helpers get
// `helper_keep_alive`, 3), and unloaded sooner when memory is tight (ollama/residency.ts). A cold load takes seconds and
// blows the decision timeout, so a message after a longer pause may fall back to keywords while the failure's warm-up
// loads it again. The user tried 3 minutes (2026-12-11) and went back to 30 (2026-12-12): it was cold after any pause.
const CONTEXT_WINDOW = 65_536;
const LIST_CACHE_MS = 60_000;

let listCache: { baseUrl: string; models: string[]; at: number } | null = null;

/** Drops the cached list (setup calls it after a download, setup/ollama.ts). */
export function forgetOllamaDecisionModels(): void {
  listCache = null;
}

/** Installed Ollama models that report the "decision" capability. Throws when Ollama is unreachable. */
export async function listOllamaDecisionModels(settings: Settings): Promise<string[]> {
  const baseUrl = settings.ollama.base_url;
  if (listCache?.baseUrl === baseUrl && Date.now() - listCache.at < LIST_CACHE_MS) return listCache.models;

  const tags = await fetch(`${baseUrl}/api/tags`, { signal: AbortSignal.timeout(4000) });
  if (!tags.ok) throw new Error(`Ollama HTTP ${tags.status}`);
  const names = (((await tags.json()) as { models?: Array<{ name: string }> }).models ?? []).map((m) => m.name);

  const shown = await Promise.all(
    names.map(async (name) => {
      try {
        const resp = await fetch(`${baseUrl}/api/show`, {
          method: "POST",
          headers: { "Content-Type": "application/json" },
          body: JSON.stringify({ model: name }),
          signal: AbortSignal.timeout(4000),
        });
        const info = resp.ok ? ((await resp.json()) as { capabilities?: string[] }) : {};
        return info.capabilities?.includes("decision") ? name : null;
      } catch {
        return null;
      }
    }),
  );
  const models = shown.filter((n): n is string => n !== null);
  listCache = { baseUrl, models, at: Date.now() };
  return models;
}

/** Same list, or [] when Ollama is unreachable. */
export const ollamaDecisionModelsOrEmpty = (settings: Settings) => listOllamaDecisionModels(settings).catch(() => [] as string[]);

/**
 * The configured model, else the first installed decision model. A model resolved from a blank setting is noted, so
 * every helper call to it (the reranker on the same model) sends the decision keep-alive (`keepAliveFor`).
 */
export async function resolveOllamaDecisionModel(settings: Settings): Promise<string> {
  const configured = settings.decision.model.trim();
  if (configured) return configured;
  const [first] = await listOllamaDecisionModels(settings);
  if (!first) throw new Error("no Ollama decision model installed (try: ollama pull clef-flash)");
  if (settings.decision.provider === "ollama") noteHelperModel(first, "decision");
  return first;
}

/** Thrown when memory is too tight to load the decision model; callers fall back as on any failure. */
export class DecisionSkippedError extends Error {
  constructor(readonly reason: string) {
    super(reason);
    this.name = "DecisionSkippedError";
  }
}

/**
 * Why the Ollama decision model shouldn't be asked right now (memory is tight and it isn't loaded: loading it would
 * cost seconds and add to the pressure), or null. Only the server manages memory, so elsewhere always null.
 */
export async function ollamaDecisionSkipReason(settings: Settings): Promise<string | null> {
  if (settings.decision.provider !== "ollama" || !ollamaResidency()) return null;
  const model = await resolveOllamaDecisionModel(settings).catch(() => "");
  if (!model) return null;
  // Known as a helper from now on, even before it is first asked (a blank setting resolves to an installed model).
  noteHelperModel(model, "decision");
  return helperSkipReason(model, "decision");
}

export async function ollamaDecide(
  settings: Settings,
  state: unknown,
  questions: Questions,
  opts: DecideOptions = {},
  /** The warm-up: it has already been allowed to load the model (`mayWarm`). */
  load = false,
): Promise<Answers> {
  const model = await resolveOllamaDecisionModel(settings);
  if (!load) {
    const skip = ollamaResidency() ? await helperSkipReason(model, "decision") : null;
    if (skip) throw new DecisionSkippedError(skip);
  }
  return trackOllamaCall(model, "decision", () =>
    systemOneDecide(
      {
        url: `${settings.ollama.base_url}/v1/systemone`,
        headers: { "Content-Type": "application/json" },
        model,
        provider: "ollama",
        contextWindow: CONTEXT_WINDOW,
        extra: keepAliveFor(settings, model),
      },
      state,
      questions,
      opts,
    ),
  );
}

/** A warm-up in progress (for which model), and when one last finished: the tool picker reads both (decision/tool-groups.ts). */
let warming: { model: string; done: Promise<void> } | null = null;
let readyAt = 0;

/**
 * Load the decision model in the background so the first real message doesn't pay the cold start. Also called by
 * the tool picker after the model failed to answer, so it is loaded again by the next message. One at a time per model.
 */
export function warmOllamaDecisionModel(settings: Settings): void {
  if (settings.decision.provider !== "ollama") return;
  const model = settings.decision.model ?? "";
  if (warming?.model === model) return;
  // While memory is tight it isn't loaded: the residency manager runs this again once it eases (ollama/residency.ts).
  const residency = ollamaResidency();
  const done = (residency ? residency.mayWarm(settings).catch(() => true) : Promise.resolve(true))
    .then(async (go) => {
      if (!go) return;
      await ollamaDecide(settings, "warm-up", { ready: { type: "noul", instructions: "Is this a warm-up request?" } }, {
        signal: AbortSignal.timeout(120_000),
      }, true);
      readyAt = Date.now();
      console.info(`[decision] Ollama decision model loaded`);
    })
    .catch((err) => console.warn(`[decision] Ollama decision model warm-up failed: ${err instanceof Error ? err.message : String(err)}`))
    .finally(() => {
      if (warming?.done === done) warming = null;
    });
  warming = { model, done };
}

/** A warm-up is loading the decision model right now: asking it would only time out. */
export const ollamaDecisionWarming = (): boolean => warming !== null;
/** When a warm-up last loaded the decision model (epoch ms; 0 never). */
export const ollamaDecisionReadyAt = (): number => readyAt;
