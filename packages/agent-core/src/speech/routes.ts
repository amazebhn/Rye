import { Hono } from "hono";
import { getSettings, readModelOverrides, writeModelOverrides } from "../config.js";
import { MAX_AUDIO_BYTES, audioExtension, findMlxWhisper, resolveSttCommand, transcribe, type Transcription } from "./transcribe.js";
import { shebangInterpreter, warmTranscriber, type SttWorker } from "./warm.js";
import { transcriptionQueue } from "./queue.js";
import { STT_MODELS, sttModel, sttModelDownloaded, validSttModel } from "./models.js";
import { buildSttPrompt, parseWords, type VocabularySources } from "./vocabulary.js";

interface SpeechDeps {
  command?: () => string | null;
  run?: (command: string, audio: Uint8Array, extension: string, prompt?: string) => Promise<Transcription>;
  /** The warm transcriber, or null to run the command for every recording (tests inject one or null). */
  worker?: () => SttWorker | null;
  /** Whether a model is on this machine (tests inject one; the real one reads Hugging Face's cache). */
  downloaded?: (model: string) => boolean;
  /** Where the chosen model is kept (tests inject one; the real one is model-settings.json). */
  modelChoice?: { get(): string | null; set(model: string | null): void };
  /** "Words to recognise" (tests inject them; the real ones are in model-settings.json). */
  wordsChoice?: { get(): string[]; set(words: string[]): void };
  /** The rest of the vocabulary: the glossary, agents, connections, tasks (server.ts; none without it). */
  vocabulary?: () => Omit<VocabularySources, "words">;
}

/** How long the vocabulary is reused before it is read again (passes come every 1.5 s while dictating). */
const VOCABULARY_TTL_MS = 10_000;
/** The most of the composer's corrected words read from a request. */
const CONTEXT_MAX_CHARS = 400;

const savedWordsChoice = {
  get: () => readModelOverrides().stt_words ?? [],
  set: (words: string[]) => {
    const overrides = readModelOverrides();
    if (words.length === 0) delete overrides.stt_words;
    else overrides.stt_words = words;
    writeModelOverrides(overrides);
  },
};

/** The composer's corrected words (`X-Dictation-Context`, URI-encoded); "" when absent or unreadable. */
function requestContext(header: string | undefined): string {
  if (!header) return "";
  try {
    return decodeURIComponent(header).slice(-CONTEXT_MAX_CHARS);
  } catch {
    return "";
  }
}

const savedModelChoice = {
  get: () => readModelOverrides().stt_model ?? null,
  set: (model: string | null) => {
    const overrides = readModelOverrides();
    if (model === null) delete overrides.stt_model;
    else overrides.stt_model = model;
    writeModelOverrides(overrides);
  },
};

let shared: { python: string; model: string; worker: SttWorker } | null = null;

/** A model not yet downloaded loads only after it downloads, which for the large ones takes minutes. */
const DOWNLOAD_READY_TIMEOUT_MS = 20 * 60_000;

/**
 * The warm mlx_whisper worker (warm.ts) when the default transcriber is in use: no `speech.stt_command`, and an
 * `mlx_whisper` script whose shebang names its Python. A configured command always runs as configured. A change of
 * model (Settings → General → Voice) stops the running worker; the next one loads the new model.
 */
export function defaultSttWorker(): SttWorker | null {
  const settings = getSettings();
  if (settings.speech.stt_command.trim()) {
    shared?.worker.stop();
    shared = null;
    return null;
  }
  const mlx = findMlxWhisper();
  const python = mlx ? shebangInterpreter(mlx) : null;
  if (!python) return null;
  const model = sttModel(settings.speech);
  if (shared?.python !== python || shared.model !== model) {
    shared?.worker.stop();
    const readyTimeoutMs = sttModelDownloaded(model) ? undefined : DOWNLOAD_READY_TIMEOUT_MS;
    shared = { python, model, worker: warmTranscriber({ python, model, readyTimeoutMs }) };
    const worker = shared.worker;
    process.once("exit", () => worker.stop());
  }
  return shared.worker;
}

export function speechRoutes(deps: SpeechDeps = {}): Hono {
  const command = deps.command ?? (() => resolveSttCommand(getSettings().speech.stt_command, findMlxWhisper, sttModel(getSettings().speech)));
  const run = deps.run ?? transcribe;
  // Tests that inject the command or the runner never get the real worker (it would start Python).
  const worker = deps.worker ?? (deps.command || deps.run ? () => null : defaultSttWorker);
  const downloaded = deps.downloaded ?? ((model: string) => sttModelDownloaded(model));
  const choice = deps.modelChoice ?? savedModelChoice;
  // Like the worker: tests that inject the command or the runner never read or write the real settings file.
  let testWords: string[] = [];
  const wordsChoice =
    deps.wordsChoice ?? (deps.command || deps.run ? { get: () => testWords, set: (words: string[]) => { testWords = words; } } : savedWordsChoice);
  const queue = transcriptionQueue();
  const r = new Hono();

  // The glossary, agents, connections and tasks, read at most every 10 s; the user's own words every time (a file).
  let cached: { at: number; sources: Omit<VocabularySources, "words"> } | null = null;
  const vocabularySources = (): Omit<VocabularySources, "words"> => {
    if (!deps.vocabulary) return {};
    if (cached && Date.now() - cached.at < VOCABULARY_TTL_MS) return cached.sources;
    let sources: Omit<VocabularySources, "words"> = {};
    try {
      sources = deps.vocabulary();
    } catch {
      // A store that can't be read leaves its words out; dictation still works.
    }
    cached = { at: Date.now(), sources };
    return sources;
  };
  const promptFor = (context: string) => buildSttPrompt({ ...vocabularySources(), words: wordsChoice.get() }, context);

  /** What Settings → General → Voice shows: the model in use, where it was chosen, the choices, and the worker. */
  const status = () => {
    const settings = getSettings();
    const chosen = choice.get();
    const overridden = Boolean(chosen && validSttModel(chosen));
    const model = overridden ? chosen!.trim() : sttModel(settings.speech);
    const custom = settings.speech.stt_command.trim() !== "";
    const w = custom || !command() ? null : worker();
    return {
      // Whether dictation can be transcribed on this machine (the composer's mic reads this).
      stt: command() !== null,
      model,
      source: overridden ? "settings" : settings.speech.stt_model.trim() ? "config" : "default",
      // A configured speech.stt_command runs as written, so the model setting doesn't apply.
      custom_command: custom,
      state: w?.state() ?? "off",
      downloaded: downloaded(model),
      models: STT_MODELS.map((m) => ({ ...m, downloaded: downloaded(m.id) })),
      // "Words to recognise", and how many words Rye adds by itself (counts only: the words stay on the server).
      words: wordsChoice.get(),
      vocabulary: (() => {
        const v = vocabularySources();
        return { glossary: v.glossary?.length ?? 0, agents: v.agents?.length ?? 0, connections: v.connections?.length ?? 0, tasks: v.tasks?.length ?? 0 };
      })(),
    };
  };

  r.get("/", (c) => c.json(status()));

  // Choose the dictation model ({model: null} goes back to config.toml's or the default). The new model starts
  // loading at once (downloading first, if it isn't on this machine), so the next recording doesn't wait for it.
  r.put("/model", async (c) => {
    // JSON only: a page elsewhere can't send it without a preflight.
    if (!(c.req.header("content-type") ?? "").includes("application/json")) return c.json({ error: "Send JSON." }, 415);
    const body = (await c.req.json().catch(() => null)) as { model?: unknown } | null;
    const wanted = body?.model;
    if (wanted !== null && (typeof wanted !== "string" || !validSttModel(wanted))) {
      return c.json({ error: "Give a Hugging Face model (owner/name) or the full path to a model folder." }, 400);
    }
    choice.set(wanted === null ? null : wanted.trim());
    const w = command() ? worker() : null;
    if (w) void w.warm();
    return c.json(status());
  });

  // "Words to recognise": {words: "SQL, Kubernetes\nMarvin"} or {words: ["SQL", …]}, split on commas and lines.
  r.put("/words", async (c) => {
    if (!(c.req.header("content-type") ?? "").includes("application/json")) return c.json({ error: "Send JSON." }, 415);
    const body = (await c.req.json().catch(() => null)) as { words?: unknown } | null;
    const wanted = body?.words;
    const list = typeof wanted === "string" ? wanted : Array.isArray(wanted) && wanted.every((w) => typeof w === "string") ? (wanted as string[]) : null;
    if (list === null) return c.json({ error: "Give the words as text, separated by commas or lines, or as a list." }, 400);
    wordsChoice.set(parseWords(list));
    return c.json(status());
  });

  // Start the warm transcriber now, so the first recording doesn't wait for the model to load (voice mode opening,
  // dictation starting). Answers at once; `warm` says whether there is one to start.
  r.post("/warm", (c) => {
    const w = command() ? worker() : null;
    if (!w) return c.json({ warm: false });
    void w.warm();
    return c.json({ warm: true, state: w.state() });
  });

  r.post("/transcribe", async (c) => {
    const cmd = command();
    if (!cmd) return c.json({ error: "No speech-to-text command is configured (speech.stt_command)." }, 501);
    const extension = audioExtension(c.req.header("content-type"));
    if (!extension) return c.json({ error: "Send the recording as audio (mp4, webm, ogg, wav or mp3)." }, 415);
    if (Number(c.req.header("content-length") ?? 0) > MAX_AUDIO_BYTES) {
      return c.json({ error: `Recording is larger than ${MAX_AUDIO_BYTES / 1024 / 1024} MB` }, 413);
    }
    const audio = new Uint8Array(await c.req.arrayBuffer());
    if (audio.length === 0) return c.json({ error: "The recording is empty." }, 400);
    if (audio.length > MAX_AUDIO_BYTES) return c.json({ error: `Recording is larger than ${MAX_AUDIO_BYTES / 1024 / 1024} MB` }, 413);
    // `?partial=1`: an interim pass while the user is still talking. It never holds up a final pass (queue.ts):
    // one not yet started is dropped, answered `{text: null, skipped: true}`, when a final (or newer partial) arrives.
    const partial = c.req.query("partial") === "1";
    // Whisper's prompt: the user's vocabulary, then the words they corrected while dictating (never logged).
    const prompt = promptFor(requestContext(c.req.header("x-dictation-context")));
    const result = await queue.submit(partial, async () => {
      // The warm worker when there is one; the command when there isn't, or when the worker couldn't do it.
      const warm = await worker()?.transcribe(audio, extension, prompt);
      return warm && !("error" in warm) ? warm : await run(cmd, audio, extension, prompt);
    });
    if (result === null) return c.json({ text: null, skipped: true });
    return "error" in result ? c.json(result, 502) : c.json(result);
  });

  return r;
}
