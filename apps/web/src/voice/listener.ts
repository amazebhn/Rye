/**
 * Voice mode's ears. Normally Silero VAD (`@ricky0123/vad-web`, on ONNX Runtime Web in an audio worklet) finds
 * where speech starts and ends; each finished utterance (16 kHz samples) is transcribed on the Rye server
 * (`POST /speech/transcribe`, as dictation does). When the server has no transcriber, the browser's own continuous
 * speech recognition is used instead, and its results stand in for the voice detector's events.
 *
 * The voice detector's worklet, model and WebAssembly come from Rye itself (vite.config.ts `voiceRuntime`).
 */

import { loudness } from "../utils/audioCapture";
import { VOICE_PAUSE_MS, VOICE_RUNTIME_PATH, onVoicePrefsChange, readVoicePrefs } from "./prefs";

export interface ListenerEvents {
  /** Speech may have started (the user, or a noise). */
  onSpeechStart: () => void;
  /** Speech went on long enough to be real: the moment to barge in on Rye's own voice. */
  onSpeechRealStart: () => void;
  /** An utterance ended: its samples (voice detector) or its text (browser recognition). */
  onUtterance: (heard: { audio: Float32Array } | { text: string }) => void;
  /** It was only a noise. */
  onMisfire: () => void;
  /** Browser recognition only: its interim words for the utterance under way. */
  onInterim?: (text: string) => void;
  /** The browser recognition stopped for good (the voice detector reports through `startListener`'s rejection). */
  onError: (message: string) => void;
}

export interface Listener {
  kind: "vad" | "browser";
  /** Microphone loudness, 0–1, for the orb (0 for browser recognition, which doesn't share its audio). */
  level: () => number;
  /**
   * The utterance under way so far (16 kHz, from just before speech started), for interim transcription; null when
   * the user isn't speaking, and always for browser recognition (it reports its own interim words).
   */
  speechSoFar: () => Float32Array | null;
  /** While Rye speaks, ask for clearer speech before reacting, in case its own voice leaks into the microphone. */
  setSpeaking: (speaking: boolean) => void;
  /**
   * While the system voice plays, ignore the microphone (see `deafGate`): it sounds outside the page, so the
   * browser's echo cancellation can't take it out, and Rye would answer itself.
   */
  setDeaf: (deaf: boolean) => void;
  setMuted: (muted: boolean) => Promise<void>;
  destroy: () => Promise<void>;
}

/** How long the microphone stays ignored after the system voice stops (the room's echo, the speaker's tail). */
const DEAF_TAIL_MS = 600;

/**
 * Half-duplex for the system voice. Kokoro plays through the page, so the browser's echo cancellation knows
 * the sound and removes it (and the user can talk over it). `speechSynthesis` plays outside the page, so the
 * microphone hears it as the user. While it plays, and for DEAF_TAIL_MS after, speech is ignored, and a segment
 * that began then is dropped whole, even if it runs on past the end.
 */
export function deafGate(now: () => number = () => performance.now()) {
  let deaf = false;
  let until = 0;
  return {
    set(on: boolean) {
      if (on) deaf = true;
      else if (deaf) {
        deaf = false;
        until = now() + DEAF_TAIL_MS;
      }
    },
    isDeaf: () => deaf || now() < until,
  };
}

const CONSTRAINTS: MediaTrackConstraints = {
  channelCount: 1,
  // So Rye's own voice coming out of the speakers isn't heard as the user.
  echoCancellation: true,
  noiseSuppression: true,
  autoGainControl: true,
};

/**
 * Silero v5 thresholds, a little stricter than the library's defaults. The silence that ends a turn
 * (`redemptionMs`) comes from Settings → Voice → "Pause before replying" (VOICE_PAUSE_MS, 0.55 s by default).
 */
const VAD_OPTIONS = {
  positiveSpeechThreshold: 0.5,
  negativeSpeechThreshold: 0.35,
  preSpeechPadMs: 300,
  minSpeechMs: 250,
};
const SPEAKING_THRESHOLD = 0.7;
/** Frames (32 ms each for Silero v5) kept from before speech starts: the pre-speech pad. */
const PAD_FRAMES = Math.ceil(VAD_OPTIONS.preSpeechPadMs / 32);

/** Joins frames into one buffer. */
function joinFrames(frames: Float32Array[]): Float32Array {
  const out = new Float32Array(frames.reduce((n, f) => n + f.length, 0));
  let at = 0;
  for (const f of frames) {
    out.set(f, at);
    at += f.length;
  }
  return out;
}

export function micErrorMessage(err: unknown): string {
  const name = err instanceof DOMException ? err.name : err instanceof Error ? err.name : "";
  if (name === "NotAllowedError" || name === "SecurityError") {
    return "Microphone access was denied. Allow it for this site in the browser's settings, then try again.";
  }
  if (name === "NotFoundError" || name === "OverconstrainedError") return "No microphone was found.";
  if (name === "NotReadableError") return "The microphone is in use by another app.";
  return `The microphone couldn't start${err instanceof Error && err.message ? `: ${err.message}` : "."}`;
}

const runtimeBase = (dir: string) => new URL(`${import.meta.env.BASE_URL}${VOICE_RUNTIME_PATH}${dir}/`, window.location.href).href;

/** Starts listening with the voice detector. Rejects (with a message for the user) when the microphone can't start. */
export async function startVadListener(events: ListenerEvents): Promise<Listener> {
  const { MicVAD } = await import("@ricky0123/vad-web");
  const base = runtimeBase("vad");
  let level = 0;
  const gate = deafGate();
  let ignoring = false;
  // The last few frames (the detector's pre-speech pad), and the frames of the utterance under way, if any.
  const recent: Float32Array[] = [];
  let speech: Float32Array[] | null = null;
  const getStream = () => navigator.mediaDevices.getUserMedia({ audio: CONSTRAINTS });
  let vad: Awaited<ReturnType<typeof MicVAD.new>>;
  // Our own context, resumed now: voice mode was opened by a click, so the browser lets it run.
  const ctx = new AudioContext();
  await ctx.resume().catch(() => undefined);
  try {
    vad = await MicVAD.new({
      model: "v5",
      audioContext: ctx,
      baseAssetPath: base,
      onnxWASMBasePath: base,
      getStream,
      resumeStream: getStream,
      pauseStream: async (stream) => stream.getTracks().forEach((t) => t.stop()),
      ...VAD_OPTIONS,
      redemptionMs: VOICE_PAUSE_MS[readVoicePrefs().pause],
      ortConfig: (ort) => {
        ort.env.logLevel = "error";
        ort.env.wasm.numThreads = 1;
      },
      onFrameProcessed: (_probs, frame) => {
        level = Math.min(1, loudness(frame) * 6);
        const copy = new Float32Array(frame);
        recent.push(copy);
        if (recent.length > PAD_FRAMES) recent.shift();
        speech?.push(copy);
      },
      // A segment that starts while deaf (the system voice playing) is ignored from start to end.
      onSpeechStart: () => {
        ignoring = gate.isDeaf();
        if (ignoring) return;
        speech = [...recent];
        events.onSpeechStart();
      },
      onSpeechRealStart: () => {
        if (!ignoring) events.onSpeechRealStart();
      },
      onSpeechEnd: (audio) => {
        speech = null;
        if (ignoring) ignoring = false;
        else events.onUtterance({ audio });
      },
      onVADMisfire: () => {
        speech = null;
        if (ignoring) ignoring = false;
        else events.onMisfire();
      },
      startOnLoad: true,
    });
  } catch (err) {
    void ctx.close().catch(() => undefined);
    throw new Error(micErrorMessage(err));
  }
  // A change to "Pause before replying" applies at once, without reopening voice mode.
  const stopFollowingPrefs = onVoicePrefsChange((prefs) => vad.setOptions({ redemptionMs: VOICE_PAUSE_MS[prefs.pause] }));
  return {
    kind: "vad",
    level: () => level,
    speechSoFar: () => (speech ? joinFrames(speech) : null),
    setSpeaking: (speaking) => vad.setOptions({ positiveSpeechThreshold: speaking ? SPEAKING_THRESHOLD : VAD_OPTIONS.positiveSpeechThreshold }),
    setDeaf: (deaf) => gate.set(deaf),
    setMuted: async (muted) => {
      level = 0;
      speech = null;
      // Pausing stops the tracks, so the browser's microphone indicator goes off too.
      if (muted) await vad.pause();
      else await vad.start();
    },
    destroy: async () => {
      level = 0;
      stopFollowingPrefs();
      await vad.destroy().catch(() => undefined);
      await ctx.close().catch(() => undefined);
    },
  };
}

// The DOM typings don't include speech recognition (see useDictation.ts).
interface RecognitionResult {
  isFinal: boolean;
  0: { transcript: string };
}
interface Recognition {
  continuous: boolean;
  interimResults: boolean;
  lang: string;
  onresult: ((event: { resultIndex: number; results: ArrayLike<RecognitionResult> }) => void) | null;
  onerror: ((event: { error: string }) => void) | null;
  onend: (() => void) | null;
  start(): void;
  stop(): void;
  abort(): void;
}
type RecognitionCtor = new () => Recognition;

export function browserRecognitionAvailable(): boolean {
  const w = window as unknown as { SpeechRecognition?: RecognitionCtor; webkitSpeechRecognition?: RecognitionCtor };
  return Boolean(w.SpeechRecognition ?? w.webkitSpeechRecognition);
}

/** Listening through the browser's continuous speech recognition (no transcriber on the server). */
export async function startBrowserListener(events: ListenerEvents): Promise<Listener> {
  const w = window as unknown as { SpeechRecognition?: RecognitionCtor; webkitSpeechRecognition?: RecognitionCtor };
  const Ctor = w.SpeechRecognition ?? w.webkitSpeechRecognition;
  if (!Ctor) throw new Error("This browser can't recognise speech, and the Rye server has no transcriber (speech.stt_command).");
  let muted = false;
  let stopped = false;
  let rec: Recognition | null = null;
  let hearing = false;
  const gate = deafGate();

  const begin = () => {
    if (stopped || muted) return;
    const r = new Ctor();
    r.continuous = true;
    r.interimResults = true;
    r.lang = navigator.language || "en-US";
    r.onresult = (event) => {
      // The words of the utterance under way (results not yet final), shown as the user speaks.
      let interim = "";
      for (let i = event.resultIndex; i < event.results.length; i++) {
        if (!event.results[i].isFinal) interim += event.results[i][0].transcript;
      }
      if (interim.trim() && !gate.isDeaf()) events.onInterim?.(interim.trim());
      for (let i = event.resultIndex; i < event.results.length; i++) {
        const result = event.results[i];
        const text = result[0].transcript.trim();
        if (!text) continue;
        // The system voice heard through the microphone (deafGate): not the user.
        if (gate.isDeaf()) {
          if (result.isFinal) hearing = false;
          continue;
        }
        if (!hearing) {
          hearing = true;
          events.onSpeechStart();
          events.onSpeechRealStart();
        }
        if (result.isFinal) {
          hearing = false;
          events.onUtterance({ text });
        }
      }
    };
    r.onerror = (event) => {
      if (event.error === "no-speech" || event.error === "aborted") return;
      stopped = true;
      events.onError(
        event.error === "not-allowed" || event.error === "service-not-allowed"
          ? "Microphone access was denied. Allow it for this site in the browser's settings, then try again."
          : `Speech recognition stopped (${event.error}).`,
      );
    };
    // Continuous recognition still ends after a while of silence; start it again until voice mode ends.
    r.onend = () => {
      if (hearing) {
        hearing = false;
        events.onMisfire();
      }
      rec = null;
      if (!stopped && !muted) window.setTimeout(begin, 150);
    };
    r.start();
    rec = r;
  };
  begin();
  return {
    kind: "browser",
    level: () => 0,
    speechSoFar: () => null,
    setSpeaking: () => undefined,
    setDeaf: (deaf) => gate.set(deaf),
    setMuted: async (on) => {
      muted = on;
      if (on) rec?.abort();
      else if (!rec) begin();
    },
    destroy: async () => {
      stopped = true;
      rec?.abort();
    },
  };
}
