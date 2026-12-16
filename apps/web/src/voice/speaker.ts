/**
 * Voice mode's text-to-speech. Kokoro-82M in a Web Worker (kokoro.worker.ts) when it's chosen and loaded; the
 * system's own voices (`speechSynthesis`) while it loads, if it fails, or when chosen in Settings.
 *
 * Text is cut into sentences (`splitSentences`) and each is synthesised in order: the first sentence plays as soon
 * as it's ready while the next ones are generated behind it, and each buffer is scheduled to start where the last
 * one ends, so there are no gaps. `stop()` fades out over 50 ms (barge-in) and drops whatever was still queued.
 */

import { splitSentences } from "@rye/shared";
import { VOICE_RUNTIME_PATH, type VoicePrefs } from "./prefs";

export type KokoroStatus =
  | { state: "off" }
  | { state: "loading"; progress: number }
  | { state: "ready"; device: string }
  | { state: "failed"; error: string };

type WorkerOut =
  | { type: "progress"; progress: number }
  | { type: "ready"; device: string }
  | { type: "failed"; error: string }
  | { type: "audio"; id: number; epoch: number; audio: Float32Array; sampleRate: number }
  | { type: "speak-error"; id: number; epoch: number; error: string };

/**
 * The one Kokoro worker for the page, kept between voice-mode sessions so the model loads once per page (the
 * download itself is cached by the browser across reloads).
 */
class KokoroClient {
  status: KokoroStatus = { state: "off" };
  private worker: Worker | null = null;
  private listeners = new Set<(s: KokoroStatus) => void>();
  private pending = new Map<number, { resolve: (a: { audio: Float32Array; sampleRate: number }) => void; reject: (e: Error) => void }>();
  private nextId = 1;
  /**
   * Requests older than this are dropped. One counter for the page, since the worker is shared: a speaker that
   * stops (or is destroyed) moves it on, and a new speaker starts from it.
   */
  epoch = 1;

  /** Drops everything asked for so far; returns the epoch for what is asked next. */
  bump(): number {
    this.epoch += 1;
    this.worker?.postMessage({ type: "cancel", epoch: this.epoch });
    return this.epoch;
  }

  load(): void {
    if (this.worker) return;
    try {
      this.worker = new Worker(new URL("./kokoro.worker.ts", import.meta.url), { type: "module", name: "rye-voice" });
    } catch (err) {
      this.set({ state: "failed", error: err instanceof Error ? err.message : String(err) });
      return;
    }
    this.set({ state: "loading", progress: 0 });
    this.worker.onmessage = (event: MessageEvent<WorkerOut>) => this.receive(event.data);
    this.worker.onerror = (event) => {
      this.set({ state: "failed", error: event.message || "The voice worker stopped." });
      for (const p of this.pending.values()) p.reject(new Error("The voice worker stopped."));
      this.pending.clear();
    };
    const wasmBase = new URL(`${import.meta.env.BASE_URL}${VOICE_RUNTIME_PATH}tts/`, window.location.href).href;
    this.worker.postMessage({ type: "load", wasmBase });
  }

  subscribe(fn: (s: KokoroStatus) => void): () => void {
    this.listeners.add(fn);
    fn(this.status);
    return () => this.listeners.delete(fn);
  }

  /** Resolves once ready, or rejects when loading fails. */
  whenReady(): Promise<void> {
    if (this.status.state === "ready") return Promise.resolve();
    if (this.status.state === "failed" || this.status.state === "off") return Promise.reject(new Error("The voice isn't loaded."));
    return new Promise((resolve, reject) => {
      const off = this.subscribe((s) => {
        if (s.state === "ready") {
          off();
          resolve();
        } else if (s.state === "failed") {
          off();
          reject(new Error(s.error));
        }
      });
    });
  }

  synthesize(text: string, voice: string, speed: number, epoch: number): Promise<{ audio: Float32Array; sampleRate: number }> {
    const id = this.nextId++;
    return new Promise((resolve, reject) => {
      if (!this.worker) return reject(new Error("The voice isn't loaded."));
      this.pending.set(id, { resolve, reject });
      this.worker.postMessage({ type: "speak", id, epoch, text, voice, speed });
    });
  }

  private receive(msg: WorkerOut) {
    if (msg.type === "progress") {
      if (this.status.state === "loading") this.set({ state: "loading", progress: msg.progress });
    } else if (msg.type === "ready") {
      this.set({ state: "ready", device: msg.device });
    } else if (msg.type === "failed") {
      this.set({ state: "failed", error: msg.error });
    } else {
      const p = this.pending.get(msg.id);
      if (!p) return;
      this.pending.delete(msg.id);
      if (msg.type === "audio") p.resolve({ audio: msg.audio, sampleRate: msg.sampleRate });
      else p.reject(new Error(msg.error));
    }
  }

  private set(status: KokoroStatus) {
    if (status.state !== this.status.state) {
      console.debug(`[voice] kokoro ${status.state}${status.state === "ready" ? ` (${status.device})` : status.state === "failed" ? `: ${status.error}` : ""}`);
    }
    this.status = status;
    for (const fn of this.listeners) fn(status);
  }
}

const kokoro = new KokoroClient();

/** A sentence takes well under a second on WebGPU and a few on WASM; past this, give up on it rather than stay "Speaking". */
const SYNTH_TIMEOUT_MS = 30_000;

function withTimeout<T>(promise: Promise<T>, ms: number): Promise<T> {
  return new Promise((resolve, reject) => {
    const timer = window.setTimeout(() => reject(new Error("Speech synthesis timed out.")), ms);
    promise.then(
      (value) => {
        window.clearTimeout(timer);
        resolve(value);
      },
      (err: unknown) => {
        window.clearTimeout(timer);
        reject(err instanceof Error ? err : new Error(String(err)));
      },
    );
  });
}

type SynthVoice = SpeechSynthesisVoice;

/** The best-sounding system voice for the page's language: Premium, Enhanced or natural/neural voices first. */
export function pickSystemVoice(voices: SynthVoice[], language = navigator.language || "en-US"): SynthVoice | undefined {
  const lang = language.toLowerCase();
  const base = lang.split("-")[0];
  const score = (v: SynthVoice) => {
    const l = v.lang.toLowerCase().replace("_", "-");
    let s = l === lang ? 3 : l.startsWith(base) ? 2 : -10;
    if (/premium/i.test(v.name)) s += 5;
    if (/enhanced/i.test(v.name)) s += 4;
    if (/natural|neural/i.test(v.name)) s += 4;
    if (/siri/i.test(v.name)) s += 2;
    if (/google/i.test(v.name)) s += 1;
    if (v.localService) s += 0.5;
    // Novelty voices on macOS.
    if (/bells|bubbles|cellos|zarvox|whisper|bad news|good news|jester|organ|trinoids|wobble|boing|bahh|albert|superstar/i.test(v.name)) s -= 8;
    return s;
  };
  return [...voices].sort((a, b) => score(b) - score(a))[0];
}

function systemVoices(): SynthVoice[] {
  try {
    return typeof speechSynthesis === "undefined" ? [] : speechSynthesis.getVoices();
  } catch {
    return [];
  }
}

export interface SpeakerEvents {
  onSpeaking: (speaking: boolean) => void;
  /** The system voice started or stopped playing (it plays outside the page; see listener.ts `deafGate`). */
  onSystemVoice?: (playing: boolean) => void;
  onKokoro: (status: KokoroStatus) => void;
}

export class Speaker {
  private ctx: AudioContext;
  private analyser: AnalyserNode;
  private gain: GainNode;
  private samples: Float32Array<ArrayBuffer>;
  private epoch = kokoro.epoch;
  /** Audio-clock time at which the last scheduled buffer ends. */
  private playhead = 0;
  private sources = new Set<AudioBufferSourceNode>();
  /** When each scheduled buffer starts and ends, and the group it belongs to. */
  private sourceInfo = new Map<AudioBufferSourceNode, { group: number; at: number; end: number }>();
  /** Groups taken back by `dropGroup`. */
  private dropped = new Set<number>();
  private groupEngines = new Map<number, "kokoro" | "kokoro-later" | "system" | "none">();
  /** Pieces asked for (or playing) that haven't finished. */
  private active = 0;
  private speaking = false;
  private chain: Promise<void> = Promise.resolve();
  private systemTimer: number | null = null;
  private recent: Array<{ text: string; at: number }> = [];
  private unsubscribe: () => void;
  private destroyed = false;

  constructor(private events: SpeakerEvents, private prefs: () => VoicePrefs) {
    const Ctx = window.AudioContext ?? (window as unknown as { webkitAudioContext: typeof AudioContext }).webkitAudioContext;
    this.ctx = new Ctx();
    this.analyser = this.ctx.createAnalyser();
    this.analyser.fftSize = 512;
    this.samples = new Float32Array(this.analyser.fftSize);
    this.analyser.connect(this.ctx.destination);
    this.gain = this.freshGain();
    // Chrome fills the voice list asynchronously; asking once starts that.
    systemVoices();
    this.unsubscribe = kokoro.subscribe((s) => this.events.onKokoro(s));
    if (prefs().engine === "kokoro") kokoro.load();
  }

  /**
   * Speaks text that is already speakable (`speakableText`), after anything still being said. `group` ties it to a
   * step of a reply, so `dropGroup` can take back what hasn't started yet; one group keeps one engine (no switching
   * voices mid-reply when Kokoro finishes loading). `onStart` is called when its first audio plays.
   */
  say(text: string, group = 0, onStart?: () => void): void {
    const pieces = splitSentences(text);
    if (pieces.length === 0 || this.destroyed || this.dropped.has(group)) return;
    this.recent.push({ text, at: Date.now() });
    // For checking what voice mode says (the browser test listens for it); nothing in the app uses it.
    window.dispatchEvent(new CustomEvent("rye:voice-say", { detail: text }));
    void this.ctx.resume().catch(() => undefined);
    const epoch = this.epoch;
    const startedAt = performance.now();
    const prefs = this.prefs();
    this.active += pieces.length;
    this.setSpeaking(true);
    const engine = this.groupEngines.get(group) ?? this.chooseEngine(prefs);
    if (group !== 0) this.groupEngines.set(group, engine === "kokoro-later" ? "kokoro" : engine);
    let first = true;
    const firstAudio = (engineName: string) => {
      if (!first) return;
      first = false;
      onStart?.();
      // Handy when tuning; the browser check reads it too.
      console.debug(`[voice] audio ${Math.round(performance.now() - startedAt)} ms after its text (${engineName})`);
    };
    // Dropped (narration before a tool call) or stopped before it got its turn.
    const gone = () => epoch !== this.epoch || this.dropped.has(group);

    if (engine === "kokoro" || engine === "kokoro-later") {
      // Ask for every piece now: the worker synthesises them in order, so the next is ready while one plays.
      const ready = engine === "kokoro" ? Promise.resolve() : kokoro.whenReady();
      for (const piece of pieces) {
        const audio = ready.then(() => withTimeout(kokoro.synthesize(piece, prefs.voice, prefs.speed, epoch), SYNTH_TIMEOUT_MS));
        audio.catch(() => undefined);
        this.chain = this.chain.then(async () => {
          if (epoch !== this.epoch) return;
          if (gone()) return this.pieceDone();
          try {
            const { audio: samples, sampleRate } = await audio;
            if (epoch !== this.epoch) return;
            if (gone()) return this.pieceDone();
            this.schedule(samples, sampleRate, group, () => firstAudio(`kokoro ${kokoro.status.state === "ready" ? kokoro.status.device : ""}`.trim()));
          } catch {
            // This piece failed: say it with the system voice if there is one, else skip it.
            if (epoch !== this.epoch) return;
            if (!gone() && systemVoices().length > 0) await this.speakSystem(piece, prefs, epoch, () => firstAudio("system"));
            else this.pieceDone();
          }
        });
      }
    } else if (engine === "system") {
      for (const piece of pieces) {
        this.chain = this.chain.then(() => {
          if (epoch !== this.epoch) return;
          if (gone()) return this.pieceDone();
          return this.speakSystem(piece, prefs, epoch, () => firstAudio("system"));
        });
      }
    } else {
      // No voice at all (no system voices and Kokoro failed): nothing to play.
      this.active -= pieces.length;
      this.checkIdle();
    }
  }

  /** Stops speaking now (a 50 ms fade) and drops everything queued. */
  stop(): void {
    this.epoch = kokoro.bump();
    const now = this.ctx.currentTime;
    const old = this.gain;
    try {
      old.gain.cancelScheduledValues(now);
      old.gain.setValueAtTime(old.gain.value, now);
      old.gain.linearRampToValueAtTime(0, now + 0.05);
    } catch {
      // A closed context.
    }
    for (const src of this.sources) {
      try {
        src.stop(now + 0.05);
      } catch {
        // Already stopped.
      }
    }
    this.sources.clear();
    this.sourceInfo.clear();
    window.setTimeout(() => old.disconnect(), 80);
    this.gain = this.freshGain();
    if (this.systemTimer !== null) window.clearTimeout(this.systemTimer);
    this.systemTimer = null;
    try {
      if (typeof speechSynthesis !== "undefined") speechSynthesis.cancel();
    } catch {
      // Not supported.
    }
    this.events.onSystemVoice?.(false);
    this.chain = Promise.resolve();
    this.playhead = 0;
    this.active = 0;
    this.setSpeaking(false);
  }

  /**
   * Takes back a group (a step that turned out to be narration before a tool call): what of it hasn't started is
   * dropped, and a sentence already playing finishes.
   */
  dropGroup(group: number): void {
    this.dropped.add(group);
    const now = this.ctx.currentTime;
    for (const [src, info] of this.sourceInfo) {
      if (info.group !== group || info.at <= now + 0.005) continue;
      // Not started yet: its `ended` comes now and counts it done.
      try {
        src.stop();
      } catch {
        // Already stopped.
      }
    }
    // Whatever still plays decides where the next sentence starts.
    let playhead = 0;
    for (const [src, info] of this.sourceInfo) {
      if (info.group === group && info.at > now + 0.005) continue;
      if (this.sources.has(src)) playhead = Math.max(playhead, info.end);
    }
    this.playhead = playhead;
  }

  isSpeaking(): boolean {
    return this.speaking;
  }

  /** What was said in the last 20 seconds, to tell Rye's own voice picked up by the microphone from the user's. */
  recentlySpoken(): string {
    const since = Date.now() - 20_000;
    this.recent = this.recent.filter((r) => r.at >= since);
    return this.recent.map((r) => r.text).join(" ");
  }

  /** Output loudness, 0–1, for the orb. */
  level(): number {
    if (!this.speaking) return 0;
    if (this.sources.size === 0) {
      // The system voice doesn't go through Web Audio: a gentle synthetic sway instead.
      const t = performance.now() / 1000;
      return 0.18 + 0.12 * Math.sin(t * 7.3) * Math.sin(t * 2.1);
    }
    this.analyser.getFloatTimeDomainData(this.samples);
    let sum = 0;
    for (let i = 0; i < this.samples.length; i++) sum += this.samples[i] * this.samples[i];
    return Math.min(1, Math.sqrt(sum / this.samples.length) * 4);
  }

  destroy(): void {
    this.stop();
    this.destroyed = true;
    this.unsubscribe();
    void this.ctx.close().catch(() => undefined);
  }

  private chooseEngine(prefs: VoicePrefs): "kokoro" | "kokoro-later" | "system" | "none" {
    const hasSystem = systemVoices().length > 0;
    if (prefs.engine === "kokoro") {
      kokoro.load();
      const state = kokoro.status.state;
      if (state === "ready") return "kokoro";
      // While Kokoro loads the system voice speaks; with none (a bare browser), wait for Kokoro.
      if (state === "loading") return hasSystem ? "system" : "kokoro-later";
    }
    return hasSystem ? "system" : "none";
  }

  private freshGain(): GainNode {
    const g = this.ctx.createGain();
    g.gain.value = 1;
    g.connect(this.analyser);
    return g;
  }

  private schedule(samples: Float32Array, sampleRate: number, group: number, onStart: () => void) {
    const buffer = this.ctx.createBuffer(1, samples.length, sampleRate);
    buffer.copyToChannel(samples as Float32Array<ArrayBuffer>, 0);
    const src = this.ctx.createBufferSource();
    src.buffer = buffer;
    src.connect(this.gain);
    const at = Math.max(this.ctx.currentTime + 0.02, this.playhead);
    src.start(at);
    this.playhead = at + buffer.duration;
    this.sources.add(src);
    this.sourceInfo.set(src, { group, at, end: at + buffer.duration });
    window.setTimeout(() => {
      if (this.sources.has(src)) onStart();
    }, Math.max(0, (at - this.ctx.currentTime) * 1000));
    const done = () => {
      window.clearTimeout(guard);
      this.sourceInfo.delete(src);
      if (!this.sources.delete(src)) return;
      this.pieceDone();
    };
    // `ended` doesn't come if the audio clock stalls (a suspended context, a lost output device): don't stay "Speaking".
    const guard = window.setTimeout(done, (at - this.ctx.currentTime + buffer.duration) * 1000 + 2000);
    src.onended = done;
  }

  private speakSystem(text: string, prefs: VoicePrefs, epoch: number, onStart: () => void): Promise<void> {
    return new Promise((resolve) => {
      let settled = false;
      const finish = () => {
        if (settled) return;
        settled = true;
        if (this.systemTimer !== null) window.clearTimeout(this.systemTimer);
        this.systemTimer = null;
        this.events.onSystemVoice?.(false);
        if (epoch === this.epoch) this.pieceDone();
        resolve();
      };
      try {
        const u = new SpeechSynthesisUtterance(text);
        const voice = pickSystemVoice(systemVoices());
        if (voice) {
          u.voice = voice;
          u.lang = voice.lang;
        }
        u.rate = prefs.speed;
        u.onstart = onStart;
        u.onend = finish;
        u.onerror = finish;
        // Before it can be heard: the listener stops taking the microphone as the user.
        this.events.onSystemVoice?.(true);
        speechSynthesis.speak(u);
        // Some browsers never fire `end` (no audio device, a voice that failed to load): give up after a generous guess.
        const words = text.split(/\s+/).length;
        this.systemTimer = window.setTimeout(finish, (words / 2.2 / prefs.speed) * 1000 + 4000);
      } catch {
        finish();
      }
    });
  }

  private pieceDone() {
    this.active = Math.max(0, this.active - 1);
    this.checkIdle();
  }

  private checkIdle() {
    if (this.active === 0 && this.sources.size === 0) this.setSpeaking(false);
  }

  private setSpeaking(on: boolean) {
    if (this.speaking === on) return;
    this.speaking = on;
    this.events.onSpeaking(on);
  }
}
