import { describe, expect, test } from "bun:test";
import { convertResponsesTools } from "@earendil-works/pi-ai/api/openai-responses-shared";
import { copilotApiFor } from "../src/copilot-models.js";
import { copilotCompat } from "../src/llm-provider.js";

describe("copilotCompat", () => {
  test("/responses tools go out with strict: false, never without the field (which Copilot reads as strict)", () => {
    const tool = {
      name: "comment",
      description: "x",
      parameters: { type: "object", properties: { anchor: { type: "object" }, body: { type: "string" } }, required: ["body"] },
    };
    const [sent] = convertResponsesTools([tool] as never, { supportsStrictMode: copilotCompat("openai-responses").supportsStrictMode });
    expect(sent).toMatchObject({ strict: false, parameters: tool.parameters });
    expect(copilotCompat("openai-completions").supportsStrictMode).toBe(false);
  });
});

describe("copilotApiFor", () => {
  test("routes by the catalog's supported_endpoints", () => {
    expect(copilotApiFor("gpt-6.1-terra", ["/responses", "ws:/responses"])).toBe("openai-responses");
    expect(copilotApiFor("claude-haiku-4.5", ["/chat/completions", "/v1/messages"])).toBe("openai-completions");
    expect(copilotApiFor("mai-code-2", ["/chat/completions", "/responses"])).toBe("openai-completions");
    expect(copilotApiFor("gpt-6-luna-decisions", ["/v1/decisions"])).toBeNull();
  });
});
