import { describe, expect, test } from "bun:test";
import { chmodSync, mkdirSync, mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { speechRoutes } from "../src/speech/routes.js";
import { DEFAULT_MODEL, audioExtension, buildArgv, findMlxWhisper, resolveSttCommand, splitCommand, transcribe } from "../src/speech/transcribe.js";
import { STT_MODELS, hfHubCache, sttModel, sttModelDownloaded, validSttModel } from "../src/speech/models.js";
import {
  CONTEXT_MAX_TOKENS,
  PROMPT_MAX_TOKENS,
  buildSttPrompt,
  estimatePromptTokens,
  glossarySpelling,
  parseWords,
  vocabularyList,
} from "../src/speech/vocabulary.js";

describe("dictation vocabulary prompt", () => {
  test("nothing is passed when there is nothing to say", () => {
    expect(buildSttPrompt({})).toBe("");
    expect(buildSttPrompt({ words: [], glossary: [], agents: [] }, "   ")).toBe("");
  });

  test("the user's words first, then the glossary (newest first), agents, connections, tasks", () => {
    const list = vocabularyList({
      words: ["Kubernetes", "ETL"],
      glossary: [
        { key: "oms", value: "Order Management Service", kind: "acronym" },
        { key: "grpc", value: "gRPC, the RPC framework", kind: "acronym" },
        { key: "order_book", value: "The book of open orders", kind: "term" },
        { key: "etl", value: "Extract, transform, load", kind: "acronym" },
      ],
      agents: ["Marvin"],
      connections: ["shop_v2"],
      tasks: ["T-12"],
    });
    // The glossary's ETL repeats the user's word: kept once, where the user put it.
    expect(list).toEqual(["Kubernetes", "ETL", "OMS", "gRPC", "order book", "Marvin", "shop_v2", "T-12"]);
    expect(buildSttPrompt({ words: ["Kubernetes"], agents: ["Marvin"] })).toBe("Kubernetes, Marvin.");
  });

  test("glossary keys are spelled as the entry writes them", () => {
    expect(glossarySpelling({ key: "grpc", value: "Google's gRPC", kind: "acronym" })).toBe("gRPC");
    expect(glossarySpelling({ key: "oms", value: "Order Management Service", kind: "acronym" })).toBe("OMS");
    expect(glossarySpelling({ key: "postgres", value: "We run Postgres 16", kind: "term" })).toBe("Postgres");
    expect(glossarySpelling({ key: "order_book", value: "open orders", kind: "term" })).toBe("order book");
    // Only a whole word counts ("om" is not in "Order Management").
    expect(glossarySpelling({ key: "om", value: "Order Management", kind: "acronym" })).toBe("OM");
  });

  test("the prompt stays within Whisper's limit, keeping the first entries", () => {
    const words = Array.from({ length: 300 }, (_, i) => `Word${i}`);
    const prompt = buildSttPrompt({ words });
    expect(estimatePromptTokens(prompt)).toBeLessThanOrEqual(PROMPT_MAX_TOKENS);
    expect(prompt.startsWith("Word0, Word1, Word2")).toBe(true);
    expect(prompt).not.toContain("Word299");
    expect(prompt.endsWith(".")).toBe(true);
  });

  test("the corrected words come last, cut to their share from the start, at a word", () => {
    const context = `${"alpha ".repeat(200)}the SQL query`;
    const prompt = buildSttPrompt({ words: Array.from({ length: 300 }, (_, i) => `W${i}`) }, context);
    expect(prompt.endsWith("the SQL query")).toBe(true);
    expect(estimatePromptTokens(prompt)).toBeLessThanOrEqual(PROMPT_MAX_TOKENS);
    const tail = prompt.slice(prompt.indexOf(". ") + 2);
    expect(tail.startsWith("alpha")).toBe(true);
    expect(estimatePromptTokens(tail)).toBeLessThanOrEqual(CONTEXT_MAX_TOKENS);
    expect(buildSttPrompt({}, "just this")).toBe("just this");
  });

  test("words are cleaned: one line, no leading dashes, no repeats, nothing too long", () => {
    expect(parseWords("SQL, Kubernetes\nMarvin,, sql ,\r\n--rm-rf, " + "x".repeat(61))).toEqual(["SQL", "Kubernetes", "Marvin", "rm-rf"]);
    expect(parseWords(["a\u0000b", " c "])).toEqual(["a b", "c"]);
    expect(parseWords(Array.from({ length: 300 }, (_, i) => `w${i}`))).toHaveLength(200);
    expect(buildSttPrompt({ agents: ["-x"] })).toBe("x.");
  });
});

describe("dictation model", () => {
  test("accepts a Hugging Face repo or an absolute folder, nothing else", () => {
    expect(validSttModel("mlx-community/whisper-small-mlx")).toBe(true);
    expect(validSttModel("mlx-community/whisper-small.en-mlx")).toBe(true);
    expect(validSttModel("/Users/me/models/whisper")).toBe(true);
    for (const bad of ["", "whisper", "--help", "-x/y", "a/b/c", "a b/c", "../x/y", "owner/name; rm"]) expect(validSttModel(bad)).toBe(false);
    expect(STT_MODELS.every((m) => validSttModel(m.id))).toBe(true);
    expect(STT_MODELS[0].id).toBe(DEFAULT_MODEL);
  });

  test("falls back to the default when nothing (or nothing valid) is set", () => {
    expect(sttModel({ stt_model: "" })).toBe(DEFAULT_MODEL);
    expect(sttModel({ stt_model: "--evil" })).toBe(DEFAULT_MODEL);
    expect(sttModel({ stt_model: " mlx-community/whisper-tiny-mlx " })).toBe("mlx-community/whisper-tiny-mlx");
  });

  test("puts the model in the mlx_whisper command, quoted", () => {
    expect(resolveSttCommand("", () => "/x/mlx_whisper", "mlx-community/whisper-tiny-mlx")).toContain('--model "mlx-community/whisper-tiny-mlx"');
    expect(resolveSttCommand("", () => "/x/mlx_whisper")).toContain(`--model "${DEFAULT_MODEL}"`);
  });

  test("knows which models are downloaded from Hugging Face's cache", () => {
    const cache = mkdtempSync(join(tmpdir(), "rye-hf-"));
    try {
      mkdirSync(join(cache, "models--mlx-community--whisper-tiny-mlx", "snapshots", "abc"), { recursive: true });
      mkdirSync(join(cache, "models--mlx-community--whisper-base-mlx", "snapshots"), { recursive: true });
      expect(sttModelDownloaded("mlx-community/whisper-tiny-mlx", cache)).toBe(true);
      expect(sttModelDownloaded("mlx-community/whisper-base-mlx", cache)).toBe(false);
      expect(sttModelDownloaded("mlx-community/whisper-small-mlx", cache)).toBe(false);
      expect(sttModelDownloaded(cache, cache)).toBe(true);
      expect(hfHubCache({ HF_HUB_CACHE: "/a" }, "/h")).toBe("/a");
      expect(hfHubCache({ HF_HOME: "/b" }, "/h")).toBe(join("/b", "hub"));
      expect(hfHubCache({}, "/h")).toBe(join("/h", ".cache", "huggingface", "hub"));
    } finally {
      rmSync(cache, { recursive: true, force: true });
    }
  });

  test("the route lists the choices and saves a choice, warming the worker", async () => {
    let saved: string | null = null;
    let warmed = 0;
    const worker = { state: () => "off" as const, warm: async () => { warmed++; return true; }, transcribe: async () => ({ text: "" }), stop: () => undefined };
    const app = speechRoutes({
      command: () => "stt",
      run: async () => ({ text: "" }),
      worker: () => worker,
      downloaded: (m) => m === DEFAULT_MODEL,
      modelChoice: { get: () => saved, set: (m) => { saved = m; } },
    });
    const put = (body: unknown, type = "application/json") =>
      app.request("/model", { method: "PUT", headers: { "Content-Type": type }, body: JSON.stringify(body) });

    const first = await (await app.request("/")).json();
    expect(first.models.length).toBe(STT_MODELS.length);
    expect(first.models.find((m: { id: string }) => m.id === DEFAULT_MODEL).downloaded).toBe(true);

    const res = await put({ model: "mlx-community/whisper-tiny-mlx" });
    expect(res.status).toBe(200);
    const body = await res.json();
    expect(saved).toBe("mlx-community/whisper-tiny-mlx");
    expect(body.model).toBe("mlx-community/whisper-tiny-mlx");
    expect(body.source).toBe("settings");
    expect(body.downloaded).toBe(false);
    expect(warmed).toBe(1);

    expect((await put({ model: "--help" })).status).toBe(400);
    expect((await put({ model: "x/y" }, "text/plain")).status).toBe(415);
    expect(saved).toBe("mlx-community/whisper-tiny-mlx");

    expect((await put({ model: null })).status).toBe(200);
    expect(saved).toBeNull();
  });
});

function withTempDir(fn: (dir: string) => Promise<void> | void): () => Promise<void> {
  return async () => {
    const dir = mkdtempSync(join(tmpdir(), "rye-speech-test-"));
    try {
      await fn(dir);
    } finally {
      rmSync(dir, { recursive: true, force: true });
    }
  };
}

function script(dir: string, name: string, body: string): string {
  const path = join(dir, name);
  writeFileSync(path, `#!/bin/sh\n${body}\n`);
  chmodSync(path, 0o755);
  return path;
}

describe("speech-to-text command", () => {
  test("recognises the audio types browsers record", () => {
    expect(audioExtension("audio/mp4")).toBe("mp4");
    expect(audioExtension("audio/webm;codecs=opus")).toBe("webm");
    expect(audioExtension("application/json")).toBeNull();
    expect(audioExtension(undefined)).toBeNull();
  });

  test("splits quoted arguments and fills in the placeholders", () => {
    expect(splitCommand(`"/opt/my tools/stt" --lang 'en US' -q`)).toEqual(["/opt/my tools/stt", "--lang", "en US", "-q"]);
    expect(buildArgv("stt {input} -o {output_dir}", "/t/a.mp4", "/t/out")).toEqual(["stt", "/t/a.mp4", "-o", "/t/out"]);
    // No {input}: the recording is passed as the last argument.
    expect(buildArgv("stt --fast", "/t/a.mp4", "/t/out")).toEqual(["stt", "--fast", "/t/a.mp4"]);
  });

  test("the prompt fills {prompt} as one argument, and is left out (with its option) when there is none", () => {
    const prompt = "SQL, $& Marvin.";
    expect(buildArgv("stt {input} --initial-prompt={prompt}", "/t/a.wav", "/o", prompt)).toEqual(["stt", "/t/a.wav", `--initial-prompt=${prompt}`]);
    expect(buildArgv("stt {input} --initial-prompt={prompt}", "/t/a.wav", "/o")).toEqual(["stt", "/t/a.wav"]);
    expect(buildArgv("stt {input} --prompt {prompt} -q", "/t/a.wav", "/o", prompt)).toEqual(["stt", "/t/a.wav", "--prompt", prompt, "-q"]);
    expect(buildArgv("stt {input} --prompt {prompt} -q", "/t/a.wav", "/o")).toEqual(["stt", "/t/a.wav", "-q"]);
    // A command without the placeholder never gets it.
    expect(buildArgv("stt {input}", "/t/a.wav", "/o", prompt)).toEqual(["stt", "/t/a.wav"]);
    // mlx_whisper's own command carries it as --initial-prompt=….
    const mlx = resolveSttCommand("", () => "/x/mlx_whisper", "m")!;
    expect(buildArgv(mlx, "/t/a.wav", "/o", "ETL.").at(-1)).toBe("--initial-prompt=ETL.");
    expect(buildArgv(mlx, "/t/a.wav", "/o").some((a) => a.includes("initial-prompt"))).toBe(false);
  });

  test(
    "finds mlx_whisper on PATH or in a pyenv environment, but not through a pyenv shim",
    withTempDir((dir) => {
      const shims = join(dir, ".pyenv", "shims");
      const envBin = join(dir, ".pyenv", "versions", "tools_3_13", "bin");
      mkdirSync(shims, { recursive: true });
      mkdirSync(envBin, { recursive: true });
      script(shims, "mlx_whisper", "exit 127");
      expect(findMlxWhisper({ PATH: shims }, dir)).toBeNull();
      const real = script(envBin, "mlx_whisper", "exit 0");
      expect(findMlxWhisper({ PATH: shims }, dir)).toBe(real);
      const onPath = script(dir, "mlx_whisper", "exit 0");
      expect(findMlxWhisper({ PATH: `${shims}:${dir}` }, dir)).toBe(onPath);
    }),
  );

  test("a configured command wins; with none, dictation is off unless mlx_whisper is found", () => {
    expect(resolveSttCommand("  my-stt {input} ", () => "/x/mlx_whisper")).toBe("my-stt {input}");
    expect(resolveSttCommand("", () => null)).toBeNull();
    expect(resolveSttCommand("", () => "/x y/mlx_whisper")).toContain('"/x y/mlx_whisper" {input}');
  });

  test(
    "reads the transcript from the .txt the command writes, or from its output",
    withTempDir(async (dir) => {
      const toFile = script(dir, "to-file", 'mkdir -p "$2" && printf "from   the\\nfile " > "$2/recording.txt" && echo ignored');
      expect(await transcribe(`${toFile} {input} {output_dir}`, new Uint8Array([1, 2, 3]), "mp4")).toEqual({ text: "from the file" });

      const toStdout = script(dir, "to-stdout", 'case "$1" in *.webm) echo " heard it ";; *) exit 3;; esac');
      expect(await transcribe(toStdout, new Uint8Array([1]), "webm")).toEqual({ text: "heard it" });

      const failing = script(dir, "failing", "echo model missing >&2; exit 2");
      expect(await transcribe(failing, new Uint8Array([1]), "mp4")).toEqual({ error: "The transcriber exited with code 2: model missing" });

      const missing = await transcribe(join(dir, "nope"), new Uint8Array([1]), "mp4");
      expect("error" in missing && missing.error).toContain("Couldn't start the transcriber");
    }),
  );
});

describe("speech routes", () => {
  const post = (app: ReturnType<typeof speechRoutes>, body: BodyInit, type: string) =>
    app.request("/transcribe", { method: "POST", headers: { "Content-Type": type }, body });

  test("reports whether dictation is available and refuses when it isn't", async () => {
    const off = speechRoutes({ command: () => null });
    expect((await (await off.request("/")).json()).stt).toBe(false);
    expect((await post(off, new Uint8Array([1]), "audio/mp4")).status).toBe(501);
  });

  test("transcribes audio and rejects anything else", async () => {
    const seen: string[] = [];
    const app = speechRoutes({
      command: () => "stt",
      run: async (_command, audio, extension) => {
        seen.push(`${extension}:${audio.length}`);
        return extension === "ogg" ? { error: "boom" } : { text: "hello" };
      },
    });
    expect((await (await app.request("/")).json()).stt).toBe(true);
    expect(await (await post(app, new Uint8Array([1, 2]), "audio/webm;codecs=opus")).json()).toEqual({ text: "hello" });
    expect((await post(app, "{}", "application/json")).status).toBe(415);
    expect((await post(app, new Uint8Array(0), "audio/mp4")).status).toBe(400);
    expect((await post(app, new Uint8Array([1]), "audio/ogg")).status).toBe(502);
    expect(seen).toEqual(["webm:2", "ogg:1"]);
  });

  test("each recording gets the vocabulary and the composer's corrected words as its prompt", async () => {
    const prompts: Array<string | undefined> = [];
    let vocabularyReads = 0;
    const app = speechRoutes({
      command: () => "stt",
      run: async (_c, _a, _e, prompt) => {
        prompts.push(prompt);
        return { text: "ok" };
      },
      wordsChoice: { get: () => ["Kubernetes"], set: () => undefined },
      vocabulary: () => {
        vocabularyReads++;
        return { glossary: [{ key: "etl", value: "Extract, transform, load", kind: "acronym" }], agents: ["Marvin"] };
      },
    });
    const send = (headers: Record<string, string> = {}) =>
      app.request("/transcribe?partial=1", { method: "POST", headers: { "Content-Type": "audio/wav", ...headers }, body: new Uint8Array([1]) });
    await send();
    await send({ "X-Dictation-Context": encodeURIComponent("the SQL query") });
    // Unreadable context is ignored, not an error.
    expect((await send({ "X-Dictation-Context": "%E0%A4%A" })).status).toBe(200);
    expect(prompts).toEqual(["Kubernetes, ETL, Marvin.", "Kubernetes, ETL, Marvin. the SQL query", "Kubernetes, ETL, Marvin."]);
    // The stores are read once, not on every recording.
    expect(vocabularyReads).toBe(1);
  });

  test("no vocabulary and no context: no prompt", async () => {
    const prompts: Array<string | undefined> = [];
    const app = speechRoutes({ command: () => "stt", run: async (_c, _a, _e, prompt) => (prompts.push(prompt), { text: "" }) });
    await post(app, new Uint8Array([1]), "audio/wav");
    expect(prompts).toEqual([""]);
  });

  test("Words to recognise are saved from text or a list, cleaned, and shown with the automatic counts", async () => {
    let saved: string[] = [];
    const app = speechRoutes({
      command: () => "stt",
      run: async () => ({ text: "" }),
      worker: () => null,
      downloaded: () => true,
      modelChoice: { get: () => null, set: () => undefined },
      wordsChoice: { get: () => saved, set: (w) => { saved = w; } },
      vocabulary: () => ({ glossary: [{ key: "a", value: "", kind: "term" }], agents: ["M", "N"], connections: [], tasks: ["T-1"] }),
    });
    const put = (body: unknown, type = "application/json") =>
      app.request("/words", { method: "PUT", headers: { "Content-Type": type }, body: JSON.stringify(body) });
    const res = await put({ words: "SQL, Kubernetes\nsql" });
    expect(res.status).toBe(200);
    const body = await res.json();
    expect(saved).toEqual(["SQL", "Kubernetes"]);
    expect(body.words).toEqual(["SQL", "Kubernetes"]);
    expect(body.vocabulary).toEqual({ glossary: 1, agents: 2, connections: 0, tasks: 1 });
    expect((await put({ words: ["ETL", " Postgres "] })).status).toBe(200);
    expect(saved).toEqual(["ETL", "Postgres"]);
    expect((await put({ words: 3 })).status).toBe(400);
    expect((await put({ words: "x" }, "text/plain")).status).toBe(415);
    expect(saved).toEqual(["ETL", "Postgres"]);
    expect((await put({ words: "" })).status).toBe(200);
    expect(saved).toEqual([]);
  });
});
