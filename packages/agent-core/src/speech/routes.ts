import { Hono } from "hono";
import { getSettings } from "../config.js";
import { DEFAULT_MODEL, MAX_AUDIO_BYTES, audioExtension, findMlxWhisper, resolveSttCommand, transcribe, type Transcription } from "./transcribe.js";
import { shebangInterpreter, warmTranscriber, type SttWorker } from "./warm.js";
import { transcriptionQueue } from "./queue.js";

interface SpeechDeps {
  command?: () => string | null;
  run?: (command: string, audio: Uint8Array, extension: string) => Promise<Transcription>;
  /** The warm transcriber, or null to run the command for every recording (tests inject one or null). */
  worker?: () => SttWorker | null;
}

let shared: { python: string; worker: SttWorker } | null = null;

/**
 * The warm mlx_whisper worker (warm.ts) when the default transcriber is in use: no `speech.stt_command`, and an
 * `mlx_whisper` script whose shebang names its Python. A configured command always runs as configured.
 */
export function defaultSttWorker(): SttWorker | null {
  if (getSettings().speech.stt_command.trim()) {
    shared?.worker.stop();
    shared = null;
    return null;
  }
  const mlx = findMlxWhisper();
  const python = mlx ? shebangInterpreter(mlx) : null;
  if (!python) return null;
  if (shared?.python !== python) {
    shared?.worker.stop();
    shared = { python, worker: warmTranscriber({ python, model: DEFAULT_MODEL }) };
    const worker = shared.worker;
    process.once("exit", () => worker.stop());
  }
  return shared.worker;
}

export function speechRoutes(deps: SpeechDeps = {}): Hono {
  const command = deps.command ?? (() => resolveSttCommand(getSettings().speech.stt_command));
  const run = deps.run ?? transcribe;
  // Tests that inject the command or the runner never get the real worker (it would start Python).
  const worker = deps.worker ?? (deps.command || deps.run ? () => null : defaultSttWorker);
  const queue = transcriptionQueue();
  const r = new Hono();

  // Whether dictation can be transcribed on this machine.
  r.get("/", (c) => c.json({ stt: command() !== null }));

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
