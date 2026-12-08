import type { PendingPrompt } from "@rye/shared";

/** How a voice-mode run ended, told by App.tsx's sendMessage to voice mode (VoiceMode.tsx). */
export type VoiceRunEnd =
  | { kind: "done" }
  | { kind: "prompt" }
  | { kind: "paused"; rounds: number }
  | { kind: "error"; error: string }
  | { kind: "stopped" };

/** Whose sound the composer's wave shows in voice mode. */
export type VoiceWaveTone = "user" | "idle" | "rye" | "busy" | "off";

/**
 * Voice mode as the composer shows it (MessageInput's `voice`). Voice mode has no bar of its own: it is the chat box
 * with dictation's wave beside the mic, the status or the user's words as the placeholder, and the mic button to end it.
 */
export interface VoiceComposerState {
  phase: "starting" | "listening" | "hearing" | "transcribing" | "working" | "speaking" | "error";
  /** One line for the empty text box: the status ("Listening…"), the user's words so far, or the microphone's error. */
  caption: string;
  /** The caption is the user's own words (shown a little stronger than a status). */
  words: boolean;
  tone: VoiceWaveTone;
  /** The wave's recent levels, newest last (DictationWave). */
  levels: () => number[];
  /** Rye is talking: the composer's stop button stops the speech (and the rest of that reply). */
  speaking: boolean;
  stopSpeaking: () => void;
}

/**
 * A voice-mode run as it streams, told by App.tsx's sendMessage to the voice bar. The bar speaks the reply's text as
 * complete sentences arrive (`SpeechStream`, @rye/shared): text a step wrote before calling a tool was narration, so
 * `toolStart` drops what of it hasn't been spoken yet, and thinking, code, tables and tool calls written as text are
 * never spoken.
 */
export interface VoiceRunObserver {
  /** The model voice turns run on (Settings → Advanced → Voice → Model), or undefined for the chat's own. */
  model: () => string | undefined;
  /** A voice run starts. */
  begin: () => void;
  /** Reply text as it streams. */
  token: (text: string) => void;
  /** The model called a tool: what this step wrote was narration. */
  toolStart: () => void;
  /** The model is called again (after tools): a new step of the same reply. */
  stepStart: () => void;
  /** Another agent takes over: the reply so far is final. */
  handOff: () => void;
  /** The run asks a question or an approval: said when it arrives. */
  prompt: (prompt: PendingPrompt) => void;
  /** The run ended; called once. */
  ended: (end: VoiceRunEnd) => void;
}
