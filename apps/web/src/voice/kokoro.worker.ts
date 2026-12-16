/**
 * Kokoro-82M text-to-speech in a Web Worker (kokoro-js on transformers.js / ONNX Runtime Web), so synthesis never
 * blocks the page. WebGPU when the browser has an adapter, WebAssembly otherwise. The model downloads from Hugging
 * Face on first use and is cached by the browser (transformers.js' Cache Storage); ONNX Runtime's WebAssembly comes
 * from Rye itself (`wasmBase`, vite.config.ts `voiceRuntime`), never from a CDN.
 *
 * Messages in:  {type: "load", wasmBase} · {type: "speak", id, epoch, text, voice, speed} · {type: "cancel", epoch}
 * Messages out: {type: "progress", progress (0–1)} · {type: "ready", device} · {type: "failed", error}
 *               {type: "audio", id, epoch, audio (Float32Array, transferred), sampleRate} · {type: "speak-error", id, epoch, error}
 */

import { env } from "@huggingface/transformers";
import { KokoroTTS } from "kokoro-js";

const MODEL_ID = "onnx-community/Kokoro-82M-v1.0-ONNX";

type InMessage =
  | { type: "load"; wasmBase: string }
  | { type: "speak"; id: number; epoch: number; text: string; voice: string; speed: number }
  | { type: "cancel"; epoch: number };

interface WorkerScope {
  postMessage(message: unknown, transfer?: Transferable[]): void;
  onmessage: ((event: MessageEvent<InMessage>) => void) | null;
}
const scope = self as unknown as WorkerScope;
const nav = self.navigator as Navigator & { gpu?: { requestAdapter(): Promise<unknown | null> } };

let tts: KokoroTTS | null = null;
let loading: Promise<void> | null = null;
/** Requests older than this were cancelled (barge-in, a stop): dropped without synthesising. */
let currentEpoch = 0;
const queue: Array<Extract<InMessage, { type: "speak" }>> = [];
let busy = false;

async function hasWebGpu(): Promise<boolean> {
  try {
    return Boolean(nav.gpu && (await nav.gpu.requestAdapter()));
  } catch {
    return false;
  }
}

function load(wasmBase: string): Promise<void> {
  loading ??= (async () => {
    const onnx = env.backends.onnx;
    if (onnx.wasm) {
      onnx.wasm.wasmPaths = wasmBase;
      // Threads need a cross-origin-isolated page, which Rye isn't; one thread is what it would get anyway.
      onnx.wasm.numThreads = 1;
      onnx.wasm.proxy = false;
    }
    onnx.logLevel = "error";
    // Bytes per file, so progress covers the model, tokenizer and config together.
    const files = new Map<string, { loaded: number; total: number }>();
    const progress_callback = (info: { status: string; file?: string; loaded?: number; total?: number }) => {
      if (info.status !== "progress" || !info.file || !info.total) return;
      files.set(info.file, { loaded: info.loaded ?? 0, total: info.total });
      let loaded = 0;
      let total = 0;
      for (const f of files.values()) {
        loaded += f.loaded;
        total += f.total;
      }
      scope.postMessage({ type: "progress", progress: total ? loaded / total : 0 });
    };
    const attempts: Array<{ device: "webgpu" | "wasm"; dtype: "fp32" | "q8" }> = (await hasWebGpu())
      ? [{ device: "webgpu", dtype: "fp32" }, { device: "wasm", dtype: "q8" }]
      : [{ device: "wasm", dtype: "q8" }];
    let lastError: unknown;
    for (const attempt of attempts) {
      try {
        tts = await KokoroTTS.from_pretrained(MODEL_ID, { ...attempt, progress_callback });
        // The first inference compiles kernels (shaders on WebGPU); do it now, not on the first reply.
        await tts.generate("Hi.", { voice: "af_heart" });
        scope.postMessage({ type: "ready", device: attempt.device });
        return;
      } catch (err) {
        lastError = err;
        tts = null;
      }
    }
    throw lastError instanceof Error ? lastError : new Error(String(lastError));
  })().catch((err: unknown) => {
    scope.postMessage({ type: "failed", error: err instanceof Error ? err.message : String(err) });
    throw err;
  });
  return loading;
}

/** Every request gets an answer, so nothing waits forever on one that was cancelled. */
function dropped(job: Extract<InMessage, { type: "speak" }>) {
  scope.postMessage({ type: "speak-error", id: job.id, epoch: job.epoch, error: "cancelled" });
}

async function pump(): Promise<void> {
  if (busy) return;
  busy = true;
  try {
    while (queue.length > 0) {
      const job = queue.shift()!;
      if (job.epoch < currentEpoch) {
        dropped(job);
        continue;
      }
      if (!tts) {
        try {
          await loading;
        } catch {
          // Reported once by load().
        }
      }
      if (!tts || job.epoch < currentEpoch) {
        scope.postMessage({ type: "speak-error", id: job.id, epoch: job.epoch, error: "The voice isn't loaded." });
        continue;
      }
      try {
        // One of KOKORO_VOICES (prefs.ts checks the stored id); kokoro-js types it as the union of its voice ids.
        const raw = await tts.generate(job.text, { voice: job.voice as "af_heart", speed: job.speed });
        const audio = raw.audio instanceof Float32Array ? raw.audio : new Float32Array(raw.audio);
        scope.postMessage({ type: "audio", id: job.id, epoch: job.epoch, audio, sampleRate: raw.sampling_rate }, [audio.buffer]);
      } catch (err) {
        scope.postMessage({ type: "speak-error", id: job.id, epoch: job.epoch, error: err instanceof Error ? err.message : String(err) });
      }
    }
  } finally {
    busy = false;
  }
}

scope.onmessage = (event) => {
  const msg = event.data;
  if (msg.type === "load") void load(msg.wasmBase).catch(() => undefined);
  else if (msg.type === "cancel") {
    currentEpoch = Math.max(currentEpoch, msg.epoch);
    for (const job of queue.splice(0)) dropped(job);
  } else if (msg.type === "speak") {
    queue.push(msg);
    void pump();
  }
};
