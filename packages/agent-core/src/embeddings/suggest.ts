/**
 * Suggestions for the three local models Rye can use but doesn't choose by itself: the decision model, the embedding
 * model and the reranker. When one isn't set up and a model that fits is already installed in Ollama, Settings offers
 * it with one click (the user asked: "if I have ollama can it suggest the clef, nomic, and zerank I have").
 *
 * Read from what Ollama reports for each installed model (`/api/show` capabilities), never from a download. Pure, so
 * tests give it a list instead of an Ollama.
 */
import { sameModel, type OllamaModelInfo } from "./models.js";
import { ollamaRerankProblem } from "./rerank.js";

export interface ModelSuggestion {
  model: string;
  /** One sentence for the settings page: what it is and why it fits. */
  why: string;
}

export interface RerankSuggestion {
  provider: "decision" | "ollama";
  model?: string;
  /** Reranking with the decision model while it is still off: this Ollama decision model is turned on in the same save. */
  decision_model?: string;
  why: string;
}

/** A reranker that is installed in Ollama but that Ollama can't score (zerank, cross-encoders), and why. */
export interface UnusableReranker {
  model: string;
  problem: string;
}

export interface LocalModelSuggestions {
  decision?: ModelSuggestion;
  embedding?: ModelSuggestion;
  rerank?: RerankSuggestion;
  unusable_rerankers: UnusableReranker[];
}

export interface SuggestInput {
  installed: Pick<OllamaModelInfo, "name" | "capabilities">[];
  decision: { provider: string; model: string };
  embeddingModel: string;
  rerank: { provider: string; model: string };
}

/** The first name matching a preference, in the order given, else the first one. */
function preferred(names: string[], order: RegExp[]): string | undefined {
  for (const re of order) {
    const hit = names.find((n) => re.test(n));
    if (hit) return hit;
  }
  return names[0];
}

// Clef Flash first: it answers in well under the decision timeout on a laptop, which the full Clef may not.
const DECISION_ORDER = [/clef-flash/i, /clef/i];
// The model Rye defaults to first, then widely used ones; anything else after.
const EMBEDDING_ORDER = [/^nomic-embed-text/i, /mxbai-embed/i, /bge-m3/i, /embeddinggemma/i, /snowflake-arctic-embed/i];
// No Ollama model is suggested as a reranker. Measured 2026-12-09 on 12 questions (an answering note, two near misses,
// one off-topic note each; scratch benchmark through rerankWithOllama/rerankWithDecision): Clef Flash as the decision
// reranker ranked the answer first 11/12 and let no near miss through; llama3.1:8b and llama3.2 10/12 with 5 near
// misses; zerank-2 1/12. The Qwen3-Reranker build on ollama.com (dengcao/Qwen3-Reranker-0.6B) has no usable output
// layer: every token comes back at the same probability, so it has no "yes" to score.
// Installed models that are rerankers by name, so that one Ollama can't run is named rather than left unmentioned.
const RERANKER_NAME = /rerank|zerank|cross-encoder|ms-marco/i;

/** A short name for a model id: the part after a registry path, without ":latest". */
export function shortModelName(name: string): string {
  return name.split("/").pop()!.replace(/:latest$/, "");
}

export function suggestLocalModels(input: SuggestInput): LocalModelSuggestions {
  const { installed } = input;
  const withCapability = (cap: string) => installed.filter((m) => m.capabilities.includes(cap)).map((m) => m.name);
  const out: LocalModelSuggestions = { unusable_rerankers: [] };

  // Decision model: only while it is off. A provider already chosen (Clef API, a chat model) is the user's call.
  const decisionModels = withCapability("decision");
  if (input.decision.provider === "off" && decisionModels.length > 0) {
    const model = preferred(decisionModels, DECISION_ORDER)!;
    out.decision = { model, why: `${shortModelName(model)} is installed in Ollama and answers routing and tool questions locally.` };
  }

  // Embedding model: Rye always has one set (nomic-embed-text by default), so only when that one isn't installed and
  // another embedding model is. Without it search by meaning falls back to keywords (or a hosted embedder).
  const embeddingModels = withCapability("embedding");
  if (embeddingModels.length > 0 && !embeddingModels.some((m) => sameModel(m, input.embeddingModel))) {
    const model = preferred(embeddingModels, EMBEDDING_ORDER)!;
    out.embedding = { model, why: `${shortModelName(input.embeddingModel)} isn't installed in Ollama; ${shortModelName(model)} is.` };
  }

  // Rerankers Ollama can't score are named, whatever is chosen, so the user knows why they aren't offered.
  for (const m of installed) {
    if (!RERANKER_NAME.test(m.name)) continue;
    const problem = ollamaRerankProblem(m.name);
    if (problem) out.unusable_rerankers.push({ model: m.name, problem });
  }

  // Reranker: only while it is off, and always the decision model (see above for why).
  if (input.rerank.provider === "off") {
    if (input.decision.provider !== "off") {
      out.rerank = { provider: "decision", why: "Your decision model can check every note against the question in one request." };
    } else if (out.decision) {
      out.rerank = {
        provider: "decision",
        decision_model: out.decision.model,
        why: `${shortModelName(out.decision.model)} can check every note against the question in one request. This also turns it on as the decision model.`,
      };
    }
  }
  return out;
}
