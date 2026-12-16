/**
 * Voice mode preferences (Settings → Advanced → Voice), kept per browser in localStorage. Small on purpose: this
 * file is in the main bundle (Settings and the composer read it); everything that speaks or listens is in the
 * voice mode chunk, loaded when voice mode first opens.
 */

import { useEffect, useState } from "react";

export type VoiceEngine = "kokoro" | "system";

/** The model voice turns run on: the chat's own, or a faster tier (Settings → Models). */
export type VoiceModelChoice = "chat" | "low" | "medium";
export const VOICE_MODEL_CHOICES: VoiceModelChoice[] = ["chat", "low", "medium"];

/** How long a silence ends the user's turn. Shorter replies sooner but can cut in on a pause mid-thought. */
export type VoicePause = "quick" | "normal" | "patient";
export const VOICE_PAUSE_MS: Record<VoicePause, number> = { quick: 400, normal: 550, patient: 900 };
export const VOICE_PAUSES: ReadonlyArray<{ key: VoicePause; name: string }> = [
  { key: "quick", name: "Quick" },
  { key: "normal", name: "Normal" },
  { key: "patient", name: "Patient" },
];

export interface VoicePrefs {
  /** Kokoro (a local model in the browser, downloaded once) or the system's own voices. */
  engine: VoiceEngine;
  /** The silence that ends a turn (VOICE_PAUSE_MS). */
  pause: VoicePause;
  /** Say a short filler ("One sec.") when a reply is slow to start or begins with tools. */
  fillers: boolean;
  model: VoiceModelChoice;
  /** A Kokoro voice id (KOKORO_VOICES). */
  voice: string;
  /** 0.8–1.4. */
  speed: number;
}

/** Kokoro-82M's better-rated voices (kokoro-js VOICES), American then British English. */
export const KOKORO_VOICES: ReadonlyArray<{ id: string; name: string; accent: "American" | "British"; gender: "Female" | "Male" }> = [
  { id: "af_heart", name: "Heart", accent: "American", gender: "Female" },
  { id: "af_bella", name: "Bella", accent: "American", gender: "Female" },
  { id: "af_nicole", name: "Nicole", accent: "American", gender: "Female" },
  { id: "af_aoede", name: "Aoede", accent: "American", gender: "Female" },
  { id: "af_kore", name: "Kore", accent: "American", gender: "Female" },
  { id: "af_sarah", name: "Sarah", accent: "American", gender: "Female" },
  { id: "am_michael", name: "Michael", accent: "American", gender: "Male" },
  { id: "am_fenrir", name: "Fenrir", accent: "American", gender: "Male" },
  { id: "am_puck", name: "Puck", accent: "American", gender: "Male" },
  { id: "bf_emma", name: "Emma", accent: "British", gender: "Female" },
  { id: "bf_isabella", name: "Isabella", accent: "British", gender: "Female" },
  { id: "bm_george", name: "George", accent: "British", gender: "Male" },
  { id: "bm_fable", name: "Fable", accent: "British", gender: "Male" },
];

export const SPEEDS = [0.8, 0.9, 1, 1.1, 1.2, 1.4] as const;

export const DEFAULT_VOICE_PREFS: VoicePrefs = { engine: "kokoro", pause: "normal", fillers: true, model: "chat", voice: "af_heart", speed: 1 };

/** The model ids behind the low and medium tiers, as the server resolves them (`GET /models/settings`). */
export async function fetchTierModels(): Promise<Partial<Record<VoiceModelChoice, string>>> {
  const r = await fetch("/models/settings");
  if (!r.ok) return {};
  const data = (await r.json()) as { tiers?: Partial<Record<string, { effective?: string }>> };
  return { low: data.tiers?.low?.effective || undefined, medium: data.tiers?.medium?.effective || undefined };
}

const KEY = "rye-voice";
const CHANGED = "rye-voice-prefs-changed";

export function readVoicePrefs(): VoicePrefs {
  try {
    const raw = JSON.parse(localStorage.getItem(KEY) ?? "{}") as Partial<VoicePrefs>;
    const engine: VoiceEngine = raw.engine === "system" ? "system" : "kokoro";
    const model: VoiceModelChoice = raw.model === "low" || raw.model === "medium" ? raw.model : "chat";
    const voice = KOKORO_VOICES.some((v) => v.id === raw.voice) ? (raw.voice as string) : DEFAULT_VOICE_PREFS.voice;
    const speed = typeof raw.speed === "number" && raw.speed >= 0.5 && raw.speed <= 2 ? raw.speed : DEFAULT_VOICE_PREFS.speed;
    const pause: VoicePause = raw.pause === "quick" || raw.pause === "patient" ? raw.pause : "normal";
    const fillers = raw.fillers !== false;
    return { engine, pause, fillers, model, voice, speed };
  } catch {
    return DEFAULT_VOICE_PREFS;
  }
}

export function setVoicePrefs(patch: Partial<VoicePrefs>): void {
  const next = { ...readVoicePrefs(), ...patch };
  try {
    localStorage.setItem(KEY, JSON.stringify(next));
  } catch {
    // Private mode: the change lasts for this page only (the event below still applies it).
  }
  window.dispatchEvent(new CustomEvent<VoicePrefs>(CHANGED, { detail: next }));
}

/** Calls `fn` when the preferences change in this tab or another; returns the unsubscribe. For code outside React. */
export function onVoicePrefsChange(fn: (prefs: VoicePrefs) => void): () => void {
  const here = (e: Event) => fn((e as CustomEvent<VoicePrefs>).detail);
  const elsewhere = (e: StorageEvent) => {
    if (e.key === KEY || e.key === null) fn(readVoicePrefs());
  };
  window.addEventListener(CHANGED, here);
  window.addEventListener("storage", elsewhere);
  return () => {
    window.removeEventListener(CHANGED, here);
    window.removeEventListener("storage", elsewhere);
  };
}

/** The voice preferences; updates when they change here or in another tab. */
export function useVoicePrefs(): VoicePrefs {
  const [prefs, setPrefs] = useState(readVoicePrefs);
  useEffect(() => {
    const here = (e: Event) => setPrefs((e as CustomEvent<VoicePrefs>).detail);
    const elsewhere = (e: StorageEvent) => {
      if (e.key === KEY || e.key === null) setPrefs(readVoicePrefs());
    };
    window.addEventListener(CHANGED, here);
    window.addEventListener("storage", elsewhere);
    return () => {
      window.removeEventListener(CHANGED, here);
      window.removeEventListener("storage", elsewhere);
    };
  }, []);
  return prefs;
}

/** Voice mode needs the microphone and Web Audio; without them its button is hidden. */
export function voiceModeSupported(): boolean {
  return (
    typeof navigator !== "undefined" &&
    Boolean(navigator.mediaDevices?.getUserMedia) &&
    typeof window !== "undefined" &&
    ("AudioContext" in window || "webkitAudioContext" in window)
  );
}

/** Where voice mode's runtime files (voice detector worklet and model, ONNX Runtime's WebAssembly) are served from Rye itself (vite.config.ts `voiceRuntime`). */
export const VOICE_RUNTIME_PATH = "voice-runtime/";
