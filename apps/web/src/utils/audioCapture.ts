// Microphone capture as raw samples, so a recording can be transcribed while it is still growing
// (any prefix of the samples is a complete WAV) and its loudness can be drawn as a waveform.
// MediaRecorder is avoided on purpose: its container format differs per browser and a partial
// recording is not reliably a valid file.

export const TARGET_RATE = 16_000;
/** Loudness values kept for the waveform, newest last. */
export const LEVEL_HISTORY = 48;

/** Reduce the sample rate by averaging each run of input samples; speech models want 16 kHz mono. */
export function downsample(input: Float32Array, fromRate: number, toRate = TARGET_RATE): Float32Array {
  if (fromRate <= toRate) return input;
  const ratio = fromRate / toRate;
  const out = new Float32Array(Math.floor(input.length / ratio));
  for (let i = 0; i < out.length; i++) {
    const start = Math.floor(i * ratio);
    const end = Math.min(input.length, Math.floor((i + 1) * ratio));
    let sum = 0;
    for (let j = start; j < end; j++) sum += input[j];
    out[i] = sum / Math.max(1, end - start);
  }
  return out;
}

/** 16-bit mono PCM WAV. */
export function encodeWav(chunks: Float32Array[], sampleRate = TARGET_RATE): Blob {
  const samples = chunks.reduce((n, c) => n + c.length, 0);
  const view = new DataView(new ArrayBuffer(44 + samples * 2));
  const ascii = (offset: number, text: string) => {
    for (let i = 0; i < text.length; i++) view.setUint8(offset + i, text.charCodeAt(i));
  };
  ascii(0, "RIFF");
  view.setUint32(4, 36 + samples * 2, true);
  ascii(8, "WAVE");
  ascii(12, "fmt ");
  view.setUint32(16, 16, true);
  view.setUint16(20, 1, true); // PCM
  view.setUint16(22, 1, true); // mono
  view.setUint32(24, sampleRate, true);
  view.setUint32(28, sampleRate * 2, true);
  view.setUint16(32, 2, true);
  view.setUint16(34, 16, true);
  ascii(36, "data");
  view.setUint32(40, samples * 2, true);
  let offset = 44;
  for (const chunk of chunks) {
    for (let i = 0; i < chunk.length; i++, offset += 2) {
      const s = Math.max(-1, Math.min(1, chunk[i]));
      view.setInt16(offset, s < 0 ? s * 0x8000 : s * 0x7fff, true);
    }
  }
  return new Blob([view], { type: "audio/wav" });
}

/** Root-mean-square loudness of a buffer, 0 (silence) to about 1. */
export function loudness(samples: Float32Array): number {
  let sum = 0;
  for (let i = 0; i < samples.length; i++) sum += samples[i] * samples[i];
  return samples.length ? Math.sqrt(sum / samples.length) : 0;
}

/** The recording from sample `from` on, as chunks (the chunk it falls in cut there). `ends[i]` is where chunk i ends. */
export function chunksFrom(chunks: Float32Array[], ends: number[], from: number): Float32Array[] {
  if (from <= 0) return chunks;
  const out: Float32Array[] = [];
  for (let i = 0; i < chunks.length; i++) {
    if (ends[i] <= from) continue;
    const start = ends[i] - chunks[i].length;
    out.push(start >= from ? chunks[i] : chunks[i].subarray(from - start));
  }
  return out;
}

/** Loudest chunk ending after sample `from`. */
export function peakFrom(levels: number[], ends: number[], from: number): number {
  let peak = 0;
  for (let i = ends.length - 1; i >= 0 && ends[i] > from; i--) peak = Math.max(peak, levels[i]);
  return peak;
}

/** Below this a chunk is a pause between words. */
export const QUIET_LEVEL = 0.012;
/** How far back from a cut a pause is looked for. */
export const QUIET_SEARCH_SAMPLES = Math.round(0.4 * TARGET_RATE);

/**
 * Where to start a new dictation segment whose words were last heard up to sample `at`: the latest pause (a quiet
 * chunk's end) at or before `at`, no more than `within` samples back, so a word cut in half at `at` is heard whole
 * again; `at` itself when there is no pause that close. (A word heard on both sides is dropped by `dropRepeat`.)
 */
export function quietCut(levels: number[], ends: number[], at: number, within = QUIET_SEARCH_SAMPLES, quiet = QUIET_LEVEL): number {
  for (let i = ends.length - 1; i >= 0; i--) {
    if (ends[i] > at) continue;
    if (ends[i] < at - within) break;
    if (levels[i] < quiet) return ends[i];
  }
  return at;
}

export interface Capture {
  /** Recent loudness values, newest last; read by the waveform on each frame. */
  levels: number[];
  /** Loudest moment so far (from sample `from` on), to tell a silent recording from speech. */
  peak: (from?: number) => number;
  /** Seconds recorded (from sample `from` on). */
  seconds: (from?: number) => number;
  /** Samples recorded so far, at TARGET_RATE: where the audio sent now ends. */
  samples: () => number;
  /** Everything recorded so far (from sample `from` on). */
  wav: (from?: number) => Blob;
  /** Where a new segment should start, for words heard up to sample `at` (`quietCut`). */
  cutNear: (at: number) => number;
  stop: () => void;
}

export async function startCapture(): Promise<Capture> {
  const stream = await navigator.mediaDevices.getUserMedia({ audio: { echoCancellation: true, noiseSuppression: true } });
  const Ctx = window.AudioContext ?? (window as unknown as { webkitAudioContext: typeof AudioContext }).webkitAudioContext;
  const ctx = new Ctx();
  await ctx.resume().catch(() => undefined);
  const source = ctx.createMediaStreamSource(stream);
  // ScriptProcessorNode is deprecated but is the one capture path every browser still runs
  // without a separate worklet file. It only fires while connected to the destination, so it
  // goes through a silent gain to keep the microphone out of the speakers.
  const processor = ctx.createScriptProcessor(2048, 1, 1);
  const mute = ctx.createGain();
  mute.gain.value = 0;

  const chunks: Float32Array[] = [];
  const levels: number[] = [];
  // Per chunk, for dictation's segments: where it ends (in samples) and how loud it was.
  const ends: number[] = [];
  const chunkLevels: number[] = [];
  let samples = 0;
  let peak = 0;
  processor.onaudioprocess = (event) => {
    const input = event.inputBuffer.getChannelData(0);
    const level = loudness(input);
    peak = Math.max(peak, level);
    levels.push(level);
    if (levels.length > LEVEL_HISTORY) levels.shift();
    const chunk = downsample(new Float32Array(input), ctx.sampleRate);
    chunks.push(chunk);
    samples += chunk.length;
    ends.push(samples);
    chunkLevels.push(level);
  };
  source.connect(processor);
  processor.connect(mute);
  mute.connect(ctx.destination);

  return {
    levels,
    peak: (from = 0) => (from <= 0 ? peak : peakFrom(chunkLevels, ends, from)),
    seconds: (from = 0) => Math.max(0, samples - from) / TARGET_RATE,
    samples: () => samples,
    wav: (from = 0) => encodeWav(chunksFrom(chunks, ends, from)),
    cutNear: (at) => quietCut(chunkLevels, ends, at),
    stop: () => {
      processor.onaudioprocess = null;
      source.disconnect();
      processor.disconnect();
      mute.disconnect();
      stream.getTracks().forEach((track) => track.stop());
      void ctx.close().catch(() => undefined);
    },
  };
}
