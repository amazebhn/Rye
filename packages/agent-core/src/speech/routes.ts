import { Hono } from "hono";
import { getSettings, readModelOverrides, writeModelOverrides } from "../config.js";
import { MAX_AUDIO_BYTES, audioExtension, findMlxWhisper, resolveSttCommand, transcribe, type Transcription } from "./transcribe.js";
import { shebangInterpreter, warmTranscriber, type SttWorker } from "./warm.js";
import { transcriptionQueue } from "./queue.js";
import { STT_MODELS, sttModel, sttModelDownloaded, validSttModel } from "./models.js";

interface SpeechDeps {
  command?: () => string | null;
  run?: (command: string, audio: Uint8Array, extension: string) => Promise<Transcription>;
  /** The warm transcriber, or null to run the command for every recording (tests inject one or null). */
  worker?: () => SttWorker | null;
  /** Whether a model is on this machine (tests inject one; the real one reads Hugging Face's cache). */
  downloaded?: (model: string) => boolean;
  /** Where the chosen model is kept (tests inject one; the real one is model-settings.json). */
  modelChoice?: { get(): string | null; set(model: string | null): void };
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
  const queue = transcriptionQueue();
  const r = new Hono();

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
    const result = await queue.submit(partial, async () => {
      // The warm worker when there is one; the command when there isn't, or when the worker couldn't do it.
      const warm = await worker()?.transcribe(audio, extension);
      return warm && !("error" in warm) ? warm : await run(cmd, audio, extension);
    });
    if (result === null) return c.json({ text: null, skipped: true });
    return "error" in result ? c.json(result, 502) : c.json(result);
  });

  return r;
}
