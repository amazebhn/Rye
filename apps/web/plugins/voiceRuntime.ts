/**
 * Serves voice mode's runtime files from Rye itself, under `/voice-runtime/` (src/voice/prefs.ts VOICE_RUNTIME_PATH),
 * so nothing is fetched from a CDN at run time: the voice detector's audio worklet and Silero model
 * (@ricky0123/vad-web), and ONNX Runtime Web's WebAssembly for it (vad/) and for transformers.js, which runs Kokoro
 * (tts/; transformers.js ships its own build of ONNX Runtime, so its files come from its own package).
 *
 * The dev server answers them straight from node_modules; a build copies them into the output. They are only
 * requested when voice mode opens.
 */

import { createReadStream, existsSync, readFileSync, statSync } from "node:fs";
import { dirname, join } from "node:path";
import { fileURLToPath } from "node:url";
import type { Plugin } from "vite";

const MODULES = join(dirname(fileURLToPath(import.meta.url)), "..", "node_modules");

/** Published path (under voice-runtime/) → file in node_modules. */
export const VOICE_RUNTIME_FILES: Record<string, string> = {
  "vad/vad.worklet.bundle.min.js": "@ricky0123/vad-web/dist/vad.worklet.bundle.min.js",
  "vad/silero_vad_v5.onnx": "@ricky0123/vad-web/dist/silero_vad_v5.onnx",
  "vad/ort-wasm-simd-threaded.wasm": "onnxruntime-web/dist/ort-wasm-simd-threaded.wasm",
  "vad/ort-wasm-simd-threaded.mjs": "onnxruntime-web/dist/ort-wasm-simd-threaded.mjs",
  "tts/ort-wasm-simd-threaded.jsep.wasm": "@huggingface/transformers/dist/ort-wasm-simd-threaded.jsep.wasm",
  "tts/ort-wasm-simd-threaded.jsep.mjs": "@huggingface/transformers/dist/ort-wasm-simd-threaded.jsep.mjs",
};

const TYPES: Record<string, string> = {
  ".wasm": "application/wasm",
  ".mjs": "text/javascript",
  ".js": "text/javascript",
  ".onnx": "application/octet-stream",
};

const typeOf = (name: string) => TYPES[name.slice(name.lastIndexOf("."))] ?? "application/octet-stream";

/**
 * For the worker build: ONNX Runtime's bundle names its WebAssembly with `new URL(…, import.meta.url)`, so the build
 * would copy that 21 MB file a second time under assets/. It is never fetched (the Kokoro worker points ONNX Runtime
 * at voice-runtime/tts/), so the copy is dropped.
 */
export function voiceRuntimeWorker(): Plugin {
  return {
    name: "rye-voice-runtime-worker",
    generateBundle(_options, bundle) {
      for (const name of Object.keys(bundle)) {
        if (/(?:^|\/)ort-wasm-simd-threaded(?:\.jsep)?-[\w-]+\.wasm$/.test(name)) delete bundle[name];
      }
    },
  };
}

export function voiceRuntime(dir = "voice-runtime"): Plugin {
  let base = "/";
  return {
    name: "rye-voice-runtime",
    configResolved(config) {
      base = config.base;
    },
    configureServer(server) {
      const prefix = `${base}${dir}/`;
      server.middlewares.use((req, res, next) => {
        const path = (req.url ?? "").split("?")[0];
        if (!path.startsWith(prefix)) return next();
        const source = VOICE_RUNTIME_FILES[path.slice(prefix.length)];
        const file = source ? join(MODULES, source) : "";
        if (!file || !existsSync(file)) {
          res.statusCode = 404;
          res.end("Not found");
          return;
        }
        res.setHeader("Content-Type", typeOf(file));
        res.setHeader("Content-Length", String(statSync(file).size));
        res.setHeader("Cache-Control", "no-cache");
        createReadStream(file).pipe(res);
      });
    },
    generateBundle() {
      for (const [name, source] of Object.entries(VOICE_RUNTIME_FILES)) {
        this.emitFile({ type: "asset", fileName: `${dir}/${name}`, source: readFileSync(join(MODULES, source)) });
      }
    },
  };
}
