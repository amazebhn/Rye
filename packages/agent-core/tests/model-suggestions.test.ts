import { describe, expect, test } from "bun:test";
import { suggestLocalModels, type SuggestInput } from "../src/embeddings/suggest";

// What this machine's Ollama reported when this was written (2026-12-09), capabilities as /api/show gives them.
const INSTALLED = [
  { name: "embeddinggemma-2:latest", capabilities: ["embedding", "vision", "audio"] },
  { name: "huggingface.co/cstr/f2llm-v2-160m-GGUF:latest", capabilities: ["completion"] },
  { name: "huggingface.co/mradermacher/zerank-2-GGUF:latest", capabilities: ["completion", "tools", "thinking"] },
  { name: "nomic-embed-text:latest", capabilities: ["embedding"] },
  { name: "clef:latest", capabilities: ["decision"] },
  { name: "clef-flash:latest", capabilities: ["decision", "vision"] },
  { name: "llama3.2:latest", capabilities: ["completion", "tools"] },
];

const fresh = (over: Partial<SuggestInput> = {}): SuggestInput => ({
  installed: INSTALLED,
  decision: { provider: "off", model: "" },
  embeddingModel: "nomic-embed-text",
  rerank: { provider: "off", model: "" },
  ...over,
});

describe("suggestLocalModels", () => {
  test("a fresh setup is offered Clef Flash, rerank with it, and told why zerank isn't offered", () => {
    const s = suggestLocalModels(fresh());
    expect(s.decision?.model).toBe("clef-flash:latest");
    // nomic-embed-text is the default and installed: nothing to suggest.
    expect(s.embedding).toBeUndefined();
    expect(s.rerank).toMatchObject({ provider: "decision", decision_model: "clef-flash:latest" });
    expect(s.unusable_rerankers.map((r) => r.model)).toEqual(["huggingface.co/mradermacher/zerank-2-GGUF:latest"]);
    expect(s.unusable_rerankers[0].problem).toContain("Rerank server");
  });

  test("nothing is suggested for what is already set up", () => {
    const s = suggestLocalModels(fresh({ decision: { provider: "clef", model: "" }, rerank: { provider: "server", model: "" } }));
    expect(s.decision).toBeUndefined();
    expect(s.rerank).toBeUndefined();
  });

  test("with the decision model already on, reranking uses it without turning anything else on", () => {
    const s = suggestLocalModels(fresh({ decision: { provider: "chat", model: "" } }));
    expect(s.rerank).toEqual({ provider: "decision", why: expect.any(String) });
  });

  test("an installed Qwen3-Reranker isn't suggested over the decision model (the ollama.com build can't score)", () => {
    const s = suggestLocalModels(fresh({ installed: [...INSTALLED, { name: "dengcao/Qwen3-Reranker-0.6B:Q8_0", capabilities: ["completion"] }] }));
    expect(s.rerank).toMatchObject({ provider: "decision", decision_model: "clef-flash:latest" });
  });

  test("an embedding model is suggested only when the chosen one isn't installed, nomic first", () => {
    expect(suggestLocalModels(fresh({ embeddingModel: "mxbai-embed-large" })).embedding?.model).toBe("nomic-embed-text:latest");
    const noNomic = INSTALLED.filter((m) => !m.name.startsWith("nomic"));
    expect(suggestLocalModels(fresh({ installed: noNomic })).embedding?.model).toBe("embeddinggemma-2:latest");
    expect(suggestLocalModels(fresh({ embeddingModel: "nomic-embed-text:latest" })).embedding).toBeUndefined();
  });

  test("without Ollama models there is nothing to suggest", () => {
    const s = suggestLocalModels(fresh({ installed: [] }));
    expect(s).toEqual({ unusable_rerankers: [] });
  });

  test("a decision model other than Clef is still suggested", () => {
    const s = suggestLocalModels(fresh({ installed: [{ name: "some-decider:1b", capabilities: ["decision"] }] }));
    expect(s.decision?.model).toBe("some-decider:1b");
  });
});
