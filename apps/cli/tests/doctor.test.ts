import { describe, expect, test } from "bun:test";
import { EMPTY_SETUP_STATE, type SetupCheck, type SetupOverview } from "@rye/shared";
import { doctorExit, doctorLines, fixLine } from "../src/commands/doctor.js";

// `rye doctor`'s pure parts: what each fix reads as in a terminal, grouping, and the exit code.

function overview(checks: SetupCheck[], canChat: boolean): SetupOverview {
  return { checks, can_chat: canChat, first_run: false, state: { ...EMPTY_SETUP_STATE } } as unknown as SetupOverview;
}

const running: SetupCheck = {
  id: "ollama.running",
  group: "ollama",
  title: "Ollama is running",
  status: "fail",
  required: true,
  reason: "Ollama is installed but not running.",
  fix: { kind: "action", label: "Start Ollama", action: "start-ollama" },
  also: { kind: "command", label: "Or in a terminal", command: "ollama serve" },
};
const embedding: SetupCheck = {
  id: "ollama.embedding-model",
  group: "models",
  title: "Embedding model",
  status: "warn",
  required: false,
  reason: "nomic-embed-text isn't downloaded.",
  fix: { kind: "pull", label: "Download", model: "nomic-embed-text", size: 274e6 },
};
const copilot: SetupCheck = { id: "copilot.signed-in", group: "providers", title: "GitHub Copilot", status: "ok", required: false, reason: "Signed in." };

describe("rye doctor", () => {
  test("each fix in terminal words", () => {
    expect(fixLine({ kind: "command", label: "x", command: "ollama serve" })).toBe("Run: ollama serve");
    expect(fixLine({ kind: "link", label: "Tools", href: "/settings/tools" }, "http://localhost:8080")).toBe("Tools: http://localhost:8080/settings/tools");
    expect(fixLine({ kind: "link", label: "Download Ollama", href: "https://ollama.com/download", external: true })).toBe("Download Ollama: https://ollama.com/download");
    expect(fixLine(embedding.fix!)).toContain("ollama pull nomic-embed-text");
    expect(fixLine(running.fix!)).toBe("Start Ollama in Settings → Setup");
  });

  test("grouped like the Setup page, fixes only under what isn't ok", () => {
    const lines = doctorLines(overview([embedding, running, copilot], false)).map((l) => l.text);
    expect(lines).toEqual([
      "Copilot and Claude",
      "GitHub Copilot: Signed in.",
      "Ollama",
      "Ollama is running: Ollama is installed but not running.",
      "    Start Ollama in Settings → Setup",
      "    Run: ollama serve",
      "Models",
      "Embedding model: nomic-embed-text isn't downloaded.",
      "    Download it: ollama pull nomic-embed-text (or Download in Settings → Setup)",
    ]);
  });

  test("exit 1 when Rye can't answer, 0 when only optional things are missing", () => {
    expect(doctorExit(overview([running], true))).toBe(1);
    expect(doctorExit(overview([embedding], false))).toBe(1);
    expect(doctorExit(overview([embedding, copilot], true))).toBe(0);
  });
});
