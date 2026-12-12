import { useCallback, useEffect, useRef, useState } from "react";
import { startCapture, type Capture } from "./audioCapture";
import { applyResult, beginSpan, dictationContext, noteEdit, type DictationSpan } from "./dictationSegments";

export { joinDictation } from "./dictationSegments";

// Dictation has two engines:
//  - "local": capture the microphone in the browser and transcribe on the Rye server
//    (GET /speech/ says whether it can). Works in every browser and keeps audio on this machine.
//    While recording, the current segment's audio is re-transcribed every 1.5 s so words appear
//    as they are said; the last pass after stopping is the one that stays.
//  - "browser": the browser's own speech recognition, used only when the server has no transcriber.
//    It depends on the browser vendor's online speech service and is missing in Firefox.
//
// Edits survive (dictationSegments.ts): when the user changes the dictated words while dictating, those words become
// theirs as typed. Later passes transcribe only the audio after them and write only after them; a pass that was
// already running for the older audio is thrown away. The composer tells the hook about every change (`sync`).

// The DOM typings don't include speech recognition, so the shapes used are declared here.
interface RecognitionResult {
  isFinal: boolean;
  0: { transcript: string };
}
interface Recognition {
  continuous: boolean;
  interimResults: boolean;
  lang: string;
  onresult: ((event: { results: ArrayLike<RecognitionResult> }) => void) | null;
  onerror: ((event: { error: string }) => void) | null;
  onend: (() => void) | null;
  start(): void;
  stop(): void;
  abort(): void;
}
type RecognitionCtor = new () => Recognition;

function recognitionCtor(): RecognitionCtor | undefined {
  if (typeof window === "undefined") return undefined;
  const w = window as unknown as { SpeechRecognition?: RecognitionCtor; webkitSpeechRecognition?: RecognitionCtor };
  return w.SpeechRecognition ?? w.webkitSpeechRecognition;
}

const canCapture = (): boolean =>
  typeof navigator !== "undefined" &&
  Boolean(navigator.mediaDevices?.getUserMedia) &&
  ("AudioContext" in window || "webkitAudioContext" in window);

const LOCAL_SETUP_HINT = "For dictation that runs on this machine, install mlx_whisper or set speech.stt_command in config.toml.";
const BROWSER_ERRORS: Record<string, string> = {
  "not-allowed": "Microphone access was denied. Allow it for this site in the browser's settings.",
  "service-not-allowed": `Speech recognition is turned off in this browser. ${LOCAL_SETUP_HINT}`,
  "audio-capture": "No microphone was found.",
  network: `This browser couldn't reach its speech service. ${LOCAL_SETUP_HINT}`,
};

/** How often the current segment is transcribed to show words as they are said. */
const LIVE_INTERVAL_MS = 1500;
/** Past this length each live pass takes too long to be worth it; the final pass still covers everything. */
const LIVE_MAX_SECONDS = 90;
/** Below this loudness nothing was said; speech models invent words for silence, so it is never sent. */
const SPEECH_LEVEL = 0.012;

/**
 * The request for one transcription. `context` is the end of the words the user corrected while dictating, which the
 * server gives the transcriber as its prompt (with the user's vocabulary) so it carries on in their spelling. It goes
 * in a header, URI-encoded, so it never sits in a URL.
 */
function transcribeRequest(wav: Blob, partial: boolean, context?: string): Promise<Response> {
  const headers: Record<string, string> = { "Content-Type": "audio/wav" };
  if (context) headers["X-Dictation-Context"] = encodeURIComponent(context);
  return fetch(`/speech/transcribe${partial ? "?partial=1" : ""}`, { method: "POST", headers, body: wav });
}

/** Transcribes a WAV recording on the Rye server (`POST /speech/transcribe`); voice mode uses it too. */
export async function transcribeWav(wav: Blob, context?: string): Promise<string> {
  const r = await transcribeRequest(wav, false, context);
  const body = (await r.json().catch(() => ({}))) as { text?: string; error?: string };
  if (!r.ok) throw new Error(body.error ?? `Transcription failed (HTTP ${r.status}).`);
  return body.text ?? "";
}

/**
 * An interim pass on the recording so far, while the user is still talking (`?partial=1`). The server drops one
 * that hasn't started when a newer one or the final pass arrives (speech/queue.ts): null then, and on any failure.
 */
export async function transcribePartial(wav: Blob, context?: string): Promise<string | null> {
  try {
    const r = await transcribeRequest(wav, true, context);
    if (!r.ok) return null;
    const body = (await r.json()) as { text?: string | null; skipped?: boolean };
    return body.skipped || typeof body.text !== "string" ? null : body.text;
  } catch {
    return null;
  }
}

type Engine = "local" | "browser" | null;

interface Dictation {
  supported: boolean;
  listening: boolean;
  /** Local engine only: the finished recording is being turned into text. */
  transcribing: boolean;
  error: string | null;
  /** Local engine only: recent microphone loudness (newest last) for a waveform; empty otherwise. */
  levels: () => number[];
  /** Start dictating after `current`; `onText` receives the full field text. */
  start: (current: string, onText: (text: string) => void) => void;
  /** Stop listening. With `discard`, what was said is dropped instead of transcribed. */
  stop: (discard?: boolean) => void;
  /**
   * The field's text, after every change (the composer calls it from an effect). While dictating, a change to the
   * dictated words freezes them as the user left them; a change before or after them just moves them.
   */
  sync: (text: string) => void;
}

/** The field being dictated into: where the dictated words are, and the texts written that the composer hasn't echoed yet. */
interface Field {
  span: DictationSpan;
  /** Texts dictation wrote that haven't come back through `sync` yet (so they aren't mistaken for the user's edits). */
  echoes: string[];
  write: (text: string) => void;
  /** Where a new segment's audio starts, for words heard up to a sample. */
  cut: (heardTo: number) => number;
  /** Called after a freeze (the browser engine restarts its recogniser). */
  onFreeze?: () => void;
}

interface LocalSession {
  capture: Capture;
  timer: number;
  /** A live pass is running; the next tick waits for it. */
  busy: boolean;
  /** Set once stopped, so a live pass that returns late can't overwrite the final text. */
  done: boolean;
  finish: (discard: boolean) => void;
}

interface BrowserSession {
  finish: (discard: boolean) => void;
}

const NO_LEVELS: number[] = [];

export function useDictation(): Dictation {
  const [engine, setEngine] = useState<Engine>(null);
  const [listening, setListening] = useState(false);
  const [transcribing, setTranscribing] = useState(false);
  const [error, setError] = useState<string | null>(null);
  const browser = useRef<BrowserSession | null>(null);
  const local = useRef<LocalSession | null>(null);
  const field = useRef<Field | null>(null);
  const starting = useRef(false);

  useEffect(() => {
    let cancelled = false;
    const fallback: Engine = recognitionCtor() ? "browser" : null;
    void fetch("/speech/")
      .then((r) => (r.ok ? (r.json() as Promise<{ stt?: boolean }>) : { stt: false }))
      .catch(() => ({ stt: false }))
      .then((status) => { if (!cancelled) setEngine(status.stt && canCapture() ? "local" : fallback); });
    return () => {
      cancelled = true;
      browser.current?.finish(true);
      local.current?.finish(true);
    };
  }, []);

  /** Writes a pass's words after the frozen ones; false when the pass is out of date or has none. */
  const land = useCallback((f: Field, segment: number, text: string, heardTo: number): boolean => {
    if (field.current !== f) return false;
    const r = applyResult(f.span, { segment, text, heardTo });
    if (!r) return false;
    f.span = r.span;
    f.echoes.push(r.text);
    if (f.echoes.length > 8) f.echoes.shift();
    f.write(r.text);
    return true;
  }, []);

  const sync = useCallback((text: string) => {
    const f = field.current;
    if (!f) return;
    // One of dictation's own writes coming back: not an edit (and anything written before it is older still).
    const echo = f.echoes.indexOf(text);
    if (echo >= 0) {
      f.echoes.splice(0, echo + 1);
      return;
    }
    if (text === f.span.text) return;
    f.echoes = [];
    const { span, froze } = noteEdit(f.span, text, f.cut);
    f.span = span;
    if (froze) f.onFreeze?.();
  }, []);

  const startLocal = useCallback(async (f: Field) => {
    let capture: Capture;
    starting.current = true;
    // The server's warm transcriber loads while the user talks (speech/warm.ts); it answers at once.
    void fetch("/speech/warm", { method: "POST" }).catch(() => undefined);
    try {
      capture = await startCapture();
    } catch (err) {
      const denied = err instanceof DOMException && (err.name === "NotAllowedError" || err.name === "SecurityError");
      setError(denied ? BROWSER_ERRORS["not-allowed"] : BROWSER_ERRORS["audio-capture"]);
      if (field.current === f) field.current = null;
      return;
    } finally {
      starting.current = false;
    }
    if (field.current !== f) {
      // Stopped (or the composer went) while the microphone was being opened.
      capture.stop();
      return;
    }
    f.cut = (heardTo) => capture.cutNear(heardTo);

    const session: LocalSession = {
      capture,
      busy: false,
      done: false,
      timer: window.setInterval(() => {
        if (session.busy || session.done) return;
        // Only the current segment's audio: what comes after the words the user made their own.
        const { from, segment } = f.span;
        if (capture.peak(from) < SPEECH_LEVEL) return;
        const seconds = capture.seconds(from);
        if (seconds < 1 || seconds > LIVE_MAX_SECONDS) return;
        session.busy = true;
        const heardTo = capture.samples();
        // Marked partial, so it never holds up the final pass; a failed or dropped one isn't worth reporting.
        void transcribePartial(capture.wav(from), dictationContext(f.span))
          .then((text) => { if (!session.done && text) land(f, segment, text, heardTo); })
          .finally(() => { session.busy = false; });
      }, LIVE_INTERVAL_MS),
      finish: (discard) => {
        if (session.done) return;
        session.done = true;
        window.clearInterval(session.timer);
        const { from, segment } = f.span;
        const heardAny = capture.peak() >= SPEECH_LEVEL;
        const heardSegment = capture.peak(from) >= SPEECH_LEVEL;
        const heardTo = capture.samples();
        const wav = capture.wav(from);
        capture.stop();
        local.current = null;
        setListening(false);
        if (discard || !heardAny) {
          if (field.current === f) field.current = null;
          if (!discard) setError("Nothing was heard. Check the microphone and try again.");
          return;
        }
        // Nothing said since the last edit: the field already reads as the user left it.
        if (!heardSegment) {
          if (field.current === f) field.current = null;
          return;
        }
        // The final pass covers only the current segment; the field stays watched until it lands, so an edit made
        // while it runs still wins (the pass is then out of date and dropped).
        setTranscribing(true);
        void transcribeWav(wav, dictationContext(f.span))
          .then((text) => {
            if (!land(f, segment, text, heardTo) && !text.trim() && !f.span.wrote && !f.span.frozen) setError("Nothing was heard in that recording.");
          })
          .catch((e) => setError(e instanceof Error ? e.message : String(e)))
          .finally(() => {
            setTranscribing(false);
            if (field.current === f) field.current = null;
          });
      },
    };
    local.current = session;
    setListening(true);
  }, [land]);

  const startBrowser = useCallback((f: Field) => {
    const Ctor = recognitionCtor();
    if (!Ctor) return;
    let stopped = false;
    let rec: Recognition | null = null;
    /** Results of the current recogniser that came before the last edit (all final then), so not written again. */
    let skip = 0;
    let lastCount = 0;
    let interim = false;

    const end = () => {
      if (browser.current === session) browser.current = null;
      if (field.current === f) field.current = null;
      setListening(false);
    };
    const open = () => {
      const r = new Ctor();
      r.continuous = true;
      r.interimResults = true;
      r.lang = navigator.language || "en-US";
      skip = 0;
      lastCount = 0;
      interim = false;
      r.onresult = (event) => {
        if (rec !== r) return;
        lastCount = event.results.length;
        interim = lastCount > 0 && !event.results[lastCount - 1].isFinal;
        let spoken = "";
        for (let i = skip; i < event.results.length; i++) spoken += event.results[i][0].transcript;
        land(f, f.span.segment, spoken, 0);
      };
      r.onerror = (event) => {
        // "no-speech" and "aborted" just mean nothing was said or the user stopped (or an edit restarted it).
        if (event.error !== "no-speech" && event.error !== "aborted") {
          setError(BROWSER_ERRORS[event.error] ?? `Dictation stopped (${event.error}).`);
        }
      };
      r.onend = () => {
        if (rec === r) {
          rec = null;
          end();
        }
      };
      r.start();
      rec = r;
    };

    // An edit to the dictated words: what the recogniser has finished is skipped from now on. While it is still
    // revising a phrase (an interim result), that phrase would come back over the frozen words, so the recogniser is
    // restarted instead; whatever it hadn't finished yet is lost, the rest of the speech is heard by the new one.
    f.onFreeze = () => {
      const old = rec;
      if (!old || stopped) return;
      if (!interim) {
        skip = lastCount;
        return;
      }
      rec = null;
      old.onresult = null;
      old.onend = () => {
        if (stopped || field.current !== f) return end();
        try {
          open();
        } catch {
          end();
        }
      };
      old.abort();
    };

    const session: BrowserSession = {
      finish: (discard) => {
        if (stopped) return;
        stopped = true;
        if (discard && field.current === f) field.current = null;
        if (!rec) return end();
        // Stopping lets the recogniser deliver what it heard last (then onend); discarding drops it.
        if (discard) rec.abort();
        else rec.stop();
      },
    };
    try {
      open();
      browser.current = session;
      setListening(true);
    } catch {
      if (field.current === f) field.current = null;
      setError("Dictation couldn't start.");
    }
  }, [land]);

  const start = useCallback(
    (current: string, onText: (text: string) => void) => {
      if (listening || transcribing || starting.current || local.current || browser.current) return;
      if (engine !== "local" && engine !== "browser") return;
      setError(null);
      const f: Field = { span: beginSpan(current), echoes: [], write: onText, cut: (at) => at };
      field.current = f;
      if (engine === "local") void startLocal(f);
      else startBrowser(f);
    },
    [engine, listening, transcribing, startLocal, startBrowser],
  );

  const stop = useCallback((discard = false) => {
    browser.current?.finish(discard);
    if (local.current) local.current.finish(discard);
    // Stopped before the microphone opened: startLocal sees the field gone and closes it.
    else if (starting.current) field.current = null;
  }, []);

  const levels = useCallback(() => local.current?.capture.levels ?? NO_LEVELS, []);

  return { supported: engine !== null, listening, transcribing, error, levels, start, stop, sync };
}
