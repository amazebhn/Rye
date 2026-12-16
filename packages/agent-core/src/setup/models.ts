/**
 * The local models setup recommends (docs/design/onboarding.md §4.3), checked against Ollama's library on
 * 2026-12-11. Check the tags and sizes again each release: the library moves, and a renamed tag is reported in
 * words by the download ("Ollama's library has no model called …").
 *
 * Never anything smaller than ornith-1.5:9b for chat (the user: "don't want errant calls"). Below 16 GB of memory
 * nothing is recommended, only a quiet "download it anyway".
 */

import type { RecommendedModel, SetupModels } from "@rye/shared";
import { hasOllamaModel, type OllamaModelSeen } from "./ollama.js";

const GB = 1e9;
const GIB = 1024 ** 3;

export const EMBEDDING_MODEL = { model: "nomic-embed-text", role: "Search by meaning", size: 274e6 };
/** Ollama's library doesn't list its size where Rye can read it; the download says once it starts. */
export const DECISION_MODEL = { model: "clef-flash", role: "Fast routing", size: null as number | null };

export const CHAT_SMALL = { model: "ornith-1.5:9b", role: "Answers your questions", size: 6.6 * GB };
export const CHAT_BIG = { model: "qwen3.8:27b", role: "Answers your questions", size: 18 * GB };

/** Memory thresholds, in GiB as the OS reports them (a "16 GB" Mac reports 16 GiB). */
const AT_16 = 15.5;
const AT_32 = 31;
const AT_48 = 47;

/**
 * Which chat model to offer for this much memory (bytes; null when Ollama runs on another computer, whose memory
 * isn't known). 16 GB: the 9B. 32 GB: the 9B preselected, the 27B listed. 48 GB and up: the 27B preselected, the
 * 9B listed. Under 16 GB: nothing, and a sentence saying why.
 */
export function chatModelPick(memoryBytes: number | null, installed: OllamaModelSeen[]): Pick<SetupModels["chat"], "options" | "note" | "tooSmall" | "anyway"> {
  const row = (m: typeof CHAT_SMALL, extra: Partial<RecommendedModel> = {}): RecommendedModel => ({
    ...m,
    installed: hasOllamaModel(installed, m.model),
    ...extra,
  });
  if (memoryBytes === null) {
    return {
      options: [row(CHAT_SMALL, { note: "Faster, lighter" }), row(CHAT_BIG, { note: "Bigger and slower: better on hard questions" })],
      note: "Ollama runs on another computer, so Rye can't tell which fits its memory.",
      tooSmall: false,
    };
  }
  const gib = memoryBytes / GIB;
  const gb = Math.round(gib);
  if (gib < AT_16) {
    return {
      options: [],
      note: `This computer has ${gb} GB of memory. Rye's smallest recommended chat model, ${CHAT_SMALL.model}, needs about 16 GB to answer at a usable speed beside your other apps. Copilot or Claude will answer much better here.`,
      tooSmall: true,
      anyway: row(CHAT_SMALL, { note: "Slow on this computer" }),
    };
  }
  if (gib >= AT_48) {
    return {
      options: [row(CHAT_BIG, { preselected: true, note: "Bigger and slower: better on hard questions" }), row(CHAT_SMALL, { note: "Faster, lighter" })],
      note: `Picked for this computer's ${gb} GB of memory.`,
      tooSmall: false,
    };
  }
  if (gib >= AT_32) {
    return {
      options: [row(CHAT_SMALL, { preselected: true, note: "Sees images" }), row(CHAT_BIG, { note: "Bigger and slower: better on hard questions" })],
      note: `Picked for this computer's ${gb} GB of memory.`,
      tooSmall: false,
    };
  }
  return {
    options: [row(CHAT_SMALL, { preselected: true, note: "Sees images" })],
    note: `Picked for this computer's ${gb} GB of memory.`,
    tooSmall: false,
  };
}
