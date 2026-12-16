import React, { useCallback, useEffect, useRef, useState } from "react";
import type { PendingPrompt } from "@rye/shared";
import {
  approvalRetrySpeech,
  ERROR_SPEECH,
  isContinueReply,
  isLikelyEcho,
  isStopCommand,
  matchApproval,
  matchChoice,
  normalizeSpoken,
  pauseSpeech,
  promptSpeech,
  SpeechStream,
  type StreamedSentence,
} from "@rye/shared";
import { encodeWav } from "../utils/audioCapture";
import { isPermissionPrompt } from "../utils/approval";
import { transcribePartial, transcribeWav } from "../utils/useDictation";
import type { RenderMessage } from "../utils/types";
import { browserRecognitionAvailable, startBrowserListener, startVadListener, type Listener, type ListenerEvents } from "./listener";
import { fetchTierModels, readVoicePrefs, useVoicePrefs } from "./prefs";
import { Speaker, type KokoroStatus } from "./speaker";
import type { VoiceComposerState, VoiceRunObserver, VoiceWaveTone } from "./types";

/**
 * Voice mode for the chat on screen. **It draws nothing of its own** (the user found a dedicated bar, then a stage
 * with an orb, "doing too much"): it listens, speaks and reports what the composer should show (`onState`, a
 * `VoiceComposerState`), and the composer shows it the way it shows dictation: the wave beside the mic, the status
 * or the user's words as the empty box's placeholder, the mic button to end it, Stop to silence a reply.
 *
 * It is not a second chat: what the user says is sent through App.tsx's sendMessage like a typed message (with
 * `voice: true`), questions and approvals are answered through the same answer path as the composer and
 * PromptWidget, and replies are spoken sentence by sentence as they stream (`observerRef`, see voice/types.ts and
 * `SpeechStream`), never their thinking, tool-call narration, code or tables.
 *
 * Loaded lazily (App.tsx), with the voice detector, ONNX Runtime and Kokoro behind it, so none of it costs anything
 * until voice mode first opens.
 */
interface Props {
  /** What the composer should show; null when voice mode goes away. */
  onState: (state: VoiceComposerState | null) => void;
  messages: RenderMessage[];
  /** The question or approval the chat is waiting on. */
  prompt: PendingPrompt | null;
  /** A run is going in this chat. */
  loading: boolean;
  /** Sends a message, exactly as the composer would (it queues behind a run that's going). */
  onSend: (text: string) => void;
  /** Answers the pending question or approval, as the composer or PromptWidget would. */
  onAnswer: (answer: string) => void;
  /** Continue after the tool-round pause. */
  onContinue: () => void;
  onStopRun: () => void;
  /** Ends voice mode. */
  onEnd: () => void;
  /** Set while the bar is mounted: App.tsx tells it about voice runs' final replies and how they ended. */
  observerRef: React.MutableRefObject<VoiceRunObserver | null>;
}

type Mic = "starting" | "on" | "muted" | "error";

/** Whisper's usual inventions for near-silence; never worth sending. */
const NOISE_TRANSCRIPTS = new Set(["you", "thank you for watching", "thanks for watching", "bye", "uh", "um", "hmm"]);
/** Utterances shorter than this (16 kHz samples) are noises. */
const MIN_UTTERANCE_SAMPLES = 16_000 * 0.3;
/** While the user speaks, the words so far are transcribed this often (`?partial=1`), once there's this much audio. */
const INTERIM_EVERY_MS = 1000;
const INTERIM_MIN_SAMPLES = 16_000 * 1;
/** Below this microphone level (listener.level, 0–1) the user is between words. */
const QUIET_LEVEL = 0.03;
/** The live level is sampled ~30 times a second. */
const WAVE_SAMPLE_MS = 1000 / 30;

/** Which way the wave reads: the user talking, quiet listening, Rye talking, Rye busy, or nothing. */
type WaveTone = VoiceWaveTone;
/** The user's words so far are cut to this many characters from the end, so the placeholder stays one line. */
const WORDS_SHOWN = 80;
const WORDS_SHOWN_PHONE = 34;

/** How long after the message, with nothing heard yet, a filler is said. */
const FILLER_AFTER_MS = 2500;
const FILLERS = ["One sec.", "Let me check.", "Give me a moment.", "Looking into it.", "Sure, one moment."];
let lastFiller = -1;
/** A filler, never the same one twice in a row. */
function nextFiller(): string {
  let i = Math.floor(Math.random() * FILLERS.length);
  if (i === lastFiller) i = (i + 1) % FILLERS.length;
  lastFiller = i;
  return FILLERS[i];
}

/** "Last reply: heard 0.5 s · first word 4.1 s · voice 0.4 s" (transcription, the model's time to its first word, then to the first audio). */
function timingLine(t: { heard?: number; firstWord?: number; firstAudio: number }): string {
  const s = (ms: number) => `${(ms / 1000).toFixed(1)} s`;
  const parts = [
    t.heard !== undefined ? `heard ${s(t.heard)}` : null,
    t.firstWord !== undefined ? `first word ${s(t.firstWord)}` : null,
    `voice ${s(t.firstWord !== undefined ? Math.max(0, t.firstAudio - t.firstWord) : t.firstAudio)}`,
  ].filter(Boolean);
  return `Last reply: ${parts.join(" · ")}`;
}

const reducedMotion = () => window.matchMedia?.("(prefers-reduced-motion: reduce)").matches === true;

export default function VoiceMode({ onState, messages, prompt, loading, onSend, onAnswer, onContinue, onStopRun, onEnd, observerRef }: Props) {
  const [mic, setMic] = useState<Mic>("starting");
  const [micError, setMicError] = useState<string | null>(null);
  const [hearing, setHearing] = useState(false);
  const [transcribing, setTranscribing] = useState(false);
  const [speaking, setSpeaking] = useState(false);
  const [kokoro, setKokoro] = useState<KokoroStatus>({ state: "off" });
  const [notice, setNotice] = useState<string | null>(null);
  /** The user's words so far while they speak (interim passes, or browser recognition's interim results). */
  const [interim, setInterim] = useState<string | null>(null);
  /** Counts utterances, so an interim pass that comes back after its utterance ended is ignored. */
  const utteranceRef = useRef(0);
  /** Which voice the wave and orb follow (read by the level loop). */
  const waveToneRef = useRef<WaveTone>("off");
  /** The wave's recent levels, newest last (DictationWave draws one bar per value). */
  const waveRef = useRef<number[]>([]);
  const waveLevels = useCallback(() => waveRef.current, []);
  const heardMsRef = useRef<number | undefined>(undefined);
  /** The system voice is playing (the listener ignores the microphone meanwhile). */
  const systemVoiceRef = useRef(false);
  const [systemVoice, setSystemVoice] = useState(false);
  const transcribedJustNowRef = useRef(false);
  const speakerRef = useRef<Speaker | null>(null);
  const listenerRef = useRef<Listener | null>(null);
  // There is no mute control any more (ending voice mode is the way to stop listening); kept false.
  const mutedRef = useRef(false);
  // Stops the current run's reply from being read out (barge-in); set by the run observer below.
  const silenceRef = useRef<() => void>(() => undefined);
  // The model voice turns run on (Settings → Advanced → Voice → Model); undefined is the chat's own.
  const voiceModelRef = useRef<string | undefined>(undefined);
  // The latest props, read by the long-lived microphone and run callbacks.
  const live = useRef({ messages, prompt, loading, onSend, onAnswer, onContinue, onStopRun });
  live.current = { messages, prompt, loading, onSend, onAnswer, onContinue, onStopRun };

  const say = useCallback((text: string) => {
    if (text.trim()) speakerRef.current?.say(text);
  }, []);

  // The model voice turns run on: the chat's own unless a tier is picked in Settings → Advanced → Voice.
  const { model: modelChoice } = useVoicePrefs();
  useEffect(() => {
    voiceModelRef.current = undefined;
    if (modelChoice === "chat") return;
    let cancelled = false;
    void fetchTierModels()
      .then((tiers) => {
        if (!cancelled) voiceModelRef.current = tiers[modelChoice];
      })
      .catch(() => undefined);
    return () => {
      cancelled = true;
    };
  }, [modelChoice]);

  // The speaker lives as long as the bar: Kokoro starts loading now, so it's ready by the first reply.
  useEffect(() => {
    const speaker = new Speaker(
      {
        onSpeaking: (on) => {
          setSpeaking(on);
          listenerRef.current?.setSpeaking(on);
        },
        // The system voice can't be echo-cancelled: don't listen while it plays (talk-over works with Kokoro only).
        onSystemVoice: (playing) => {
          systemVoiceRef.current = playing;
          setSystemVoice(playing);
          listenerRef.current?.setDeaf(playing);
        },
        onKokoro: setKokoro,
      },
      readVoicePrefs,
    );
    speakerRef.current = speaker;
    return () => {
      speaker.destroy();
      speakerRef.current = null;
    };
  }, []);

  // Runs stream into the bar (App.tsx sendMessage): each complete sentence is spoken as it arrives (SpeechStream),
  // and a step's unspoken sentences are taken back when it turns out to be narration before a tool call.
  useEffect(() => {
    let run = 0;
    let stream = new SpeechStream();
    let spoke = false;
    // Set by barge-in: the user talked over this run, so the rest of it isn't read out.
    let silenced = false;
    let marks: { start: number; token?: number; sentence?: number; audio?: number } = { start: 0 };
    const mark = (name: "token" | "sentence" | "audio") => {
      if (marks[name] !== undefined) return;
      const ms = Math.round(performance.now() - marks.start);
      marks[name] = ms;
      console.debug(`[voice] mark first-${name} ${ms} ms after the request`);
      // The turn's breakdown, once the first audio plays: a measurement for the console, not part of the UI.
      if (name === "audio") console.debug(`[voice] ${timingLine({ heard: heardMsRef.current, firstWord: marks.token, firstAudio: ms })}`);
    };
    const group = (step: number) => run * 1000 + step;
    // Fillers ("One sec."): once a run, when it starts with a tool call before anything was heard, or when nothing
    // has been heard FILLER_AFTER_MS after the message. Not counted as the reply's first audio.
    let filled = false;
    let fillerTimer: number | null = null;
    const clearFillerTimer = () => {
      if (fillerTimer !== null) window.clearTimeout(fillerTimer);
      fillerTimer = null;
    };
    const filler = () => {
      clearFillerTimer();
      if (filled || silenced || marks.audio !== undefined || !readVoicePrefs().fillers) return;
      filled = true;
      speakerRef.current?.say(nextFiller(), 0);
    };
    const speak = (sentences: StreamedSentence[]) => {
      if (silenced) return;
      for (const s of sentences) {
        clearFillerTimer();
        mark("sentence");
        spoke = true;
        speakerRef.current?.say(s.text, group(s.step), () => mark("audio"));
      }
    };
    silenceRef.current = () => {
      silenced = true;
      clearFillerTimer();
    };
    observerRef.current = {
      model: () => voiceModelRef.current,
      begin: () => {
        run += 1;
        stream = new SpeechStream();
        spoke = false;
        silenced = false;
        marks = { start: performance.now() };
        filled = false;
        clearFillerTimer();
        fillerTimer = window.setTimeout(filler, FILLER_AFTER_MS);
        // A typed message (or a voice answer to a prompt) has no transcription time of its own.
        if (!transcribedJustNowRef.current) heardMsRef.current = undefined;
        transcribedJustNowRef.current = false;
      },
      token: (text) => {
        mark("token");
        speak(stream.push(text));
      },
      toolStart: () => {
        speakerRef.current?.dropGroup(group(stream.toolCall()));
        // Working before saying anything: say so, instead of silence.
        filler();
      },
      stepStart: () => stream.step(),
      handOff: () => {
        speak(stream.end());
        stream = new SpeechStream();
      },
      prompt: (prompt) => {
        clearFillerTimer();
        if (!silenced) speakerRef.current?.say(promptSpeech(prompt, isPermissionPrompt(prompt)), 0, () => mark("audio"));
        spoke = true;
      },
      ended: (end) => {
        clearFillerTimer();
        console.debug(`[voice] mark run-end ${Math.round(performance.now() - marks.start)} ms after the request (${end.kind})`);
        if (end.kind === "done") speak(stream.end());
        if (silenced) return;
        if (end.kind === "done" && !spoke) say("Done.");
        else if (end.kind === "paused") say(pauseSpeech(end.rounds));
        else if (end.kind === "error") say(ERROR_SPEECH);
      },
    };
    return () => {
      clearFillerTimer();
      observerRef.current = null;
      silenceRef.current = () => undefined;
    };
  }, [observerRef, say]);

  // What the user said, once it is text: an answer to the pending question or approval, a stop, a Continue, or a message.
  const route = useCallback((transcript: string) => {
    const p = live.current;
    const speaker = speakerRef.current;
    if (p.prompt && !p.loading) {
      const options = p.prompt.type === "yesno" ? ["Yes", "No"] : (p.prompt.options ?? []);
      if (isPermissionPrompt(p.prompt)) {
        const match = matchApproval(transcript, options);
        if (match.kind === "option") {
          speaker?.stop();
          p.onAnswer(match.option);
        } else {
          say(approvalRetrySpeech(options));
        }
        return;
      }
      speaker?.stop();
      p.onAnswer((p.prompt.type === "text" ? undefined : matchChoice(transcript, options)) ?? transcript);
      return;
    }
    if (isStopCommand(transcript)) {
      speaker?.stop();
      silenceRef.current();
      if (p.loading) p.onStopRun();
      return;
    }
    if (!p.loading && p.messages.at(-1)?.paused && isContinueReply(transcript)) {
      speaker?.stop();
      p.onContinue();
      return;
    }
    p.onSend(transcript);
  }, [say]);

  const heard = useCallback(async (utterance: { audio: Float32Array } | { text: string }) => {
    setHearing(false);
    if (mutedRef.current) return setInterim(null);
    let transcript: string;
    if ("audio" in utterance) {
      if (utterance.audio.length < MIN_UTTERANCE_SAMPLES) return setInterim(null);
      setTranscribing(true);
      setNotice(null);
      const startedAt = performance.now();
      try {
        // The final text always comes from the whole utterance, never from an interim pass.
        transcript = await transcribeWav(encodeWav([utterance.audio]));
        heardMsRef.current = Math.round(performance.now() - startedAt);
        transcribedJustNowRef.current = true;
        console.debug(`[voice] mark transcribed in ${heardMsRef.current} ms`);
      } catch (err) {
        setNotice(`Couldn't transcribe that: ${err instanceof Error ? err.message : String(err)}`);
        return;
      } finally {
        setTranscribing(false);
        // The interim words stay up while the final pass runs; the message itself now shows in the chat, and an
        // interim pass still coming back for this utterance is ignored.
        utteranceRef.current += 1;
        setInterim(null);
      }
    } else {
      setInterim(null);
      transcript = utterance.text;
    }
    transcript = transcript.trim();
    if (!transcript || NOISE_TRANSCRIPTS.has(normalizeSpoken(transcript))) return;
    // Rye's own voice coming back through the microphone (echo cancellation can miss): not the user.
    if (isLikelyEcho(transcript, speakerRef.current?.recentlySpoken() ?? "")) return;
    route(transcript);
  }, [route]);

  // The microphone: the voice detector with server transcription, or the browser's recognition without a transcriber.
  useEffect(() => {
    let cancelled = false;
    let listener: Listener | null = null;
    setMic("starting");
    setMicError(null);
    // Loads the server's transcriber now, so the first thing said doesn't wait for the model (speech/warm.ts).
    void fetch("/speech/warm", { method: "POST" }).catch(() => undefined);
    const events: ListenerEvents = {
      onSpeechStart: () => {
        utteranceRef.current += 1;
        setInterim(null);
        setHearing(true);
      },
      // Browser recognition's own interim words.
      onInterim: (text) => setInterim(text),
      // Barge-in: the user talking over Rye stops it at once.
      onSpeechRealStart: () => {
        if (mutedRef.current || !speakerRef.current?.isSpeaking()) return;
        speakerRef.current.stop();
        // The rest of that reply isn't read out either; what the user says next is the conversation now.
        silenceRef.current();
      },
      onUtterance: (u) => void heard(u),
      onMisfire: () => {
        setHearing(false);
        setInterim(null);
      },
      onError: (message) => {
        setMicError(message);
        setMic("error");
      },
    };
    void (async () => {
      const stt = await fetch("/speech/")
        .then((r) => (r.ok ? (r.json() as Promise<{ stt?: boolean }>) : { stt: false }))
        .catch(() => ({ stt: false }));
      if (cancelled) return;
      try {
        listener = stt.stt || !browserRecognitionAvailable() ? await startVadListener(events) : await startBrowserListener(events);
        if (!stt.stt && listener.kind === "vad") {
          await listener.destroy();
          throw new Error("The Rye server has no speech-to-text, and this browser can't recognise speech. Install mlx_whisper or set speech.stt_command in config.toml.");
        }
      } catch (err) {
        if (cancelled) return;
        setMicError(err instanceof Error ? err.message : String(err));
        setMic("error");
        return;
      }
      if (cancelled) {
        void listener.destroy();
        return;
      }
      listenerRef.current = listener;
      listener.setDeaf(systemVoiceRef.current);
      if (mutedRef.current) await listener.setMuted(true);
      setMic(mutedRef.current ? "muted" : "on");
    })();
    return () => {
      cancelled = true;
      listenerRef.current = null;
      void listener?.destroy();
    };
  }, [heard]);

  // The user's words while they speak: every second, the utterance so far is transcribed as a partial (at most one
  // in flight; the server drops a partial that hasn't started once the final arrives, so the final never waits on more
  // than the one already running). Short utterances only get the final.
  useEffect(() => {
    if (!hearing) return;
    const utterance = utteranceRef.current;
    let inFlight = false;
    const timer = window.setInterval(() => {
      if (inFlight || mutedRef.current) return;
      // Quiet right now: the user may be finishing, and a partial started now could hold up the final by its length.
      if ((listenerRef.current?.level() ?? 0) < QUIET_LEVEL) return;
      const audio = listenerRef.current?.speechSoFar();
      if (!audio || audio.length < INTERIM_MIN_SAMPLES) return;
      inFlight = true;
      void transcribePartial(encodeWav([audio]))
        .then((text) => {
          // Only while that utterance is still the one under way (or being finished).
          if (text?.trim() && utteranceRef.current === utterance) setInterim(text.trim());
        })
        .finally(() => {
          inFlight = false;
        });
    }, INTERIM_EVERY_MS);
    return () => window.clearInterval(timer);
  }, [hearing]);

  // The wave follows whose turn it is: the user's microphone while listening, Rye's own output while it speaks
  // (Kokoro through its analyser, the system voice as a gentle synthetic sway), and a slow travelling ripple while
  // it transcribes or works. ~30 samples a second; under reduced motion the levels hold still.
  useEffect(() => {
    const still = reducedMotion();
    let frame = 0;
    let lastSample = 0;
    const tick = (now: number) => {
      frame = window.requestAnimationFrame(tick);
      if (now - lastSample < WAVE_SAMPLE_MS) return;
      lastSample = now;
      const tone = waveToneRef.current;
      let level = 0;
      if (tone === "rye") level = speakerRef.current?.level() ?? 0;
      else if (tone === "user" || tone === "idle") level = listenerRef.current?.level() ?? 0;
      // The bars take raw loudness, as dictation's do: the listener's level is ×6 and the speaker's ×4 of that.
      // Working: a low ripple travelling left; muted or off: flat; reduced motion: still.
      const bar =
        still ? (tone === "off" ? 0 : 0.003)
        : tone === "rye" ? level / 4
        : tone === "user" || tone === "idle" ? level / 6
        : tone === "busy" ? 0.002 + 0.003 * (1 + Math.sin(now / 160))
        : 0;
      const wave = waveRef.current;
      wave.push(bar);
      if (wave.length > 96) wave.shift();
    };
    frame = window.requestAnimationFrame(tick);
    return () => window.cancelAnimationFrame(frame);
  }, []);

  // Escape ends voice mode, unless something on top (a dialog, a menu, search) takes it.
  useEffect(() => {
    const onKey = (e: KeyboardEvent) => {
      if (e.key !== "Escape" || e.defaultPrevented) return;
      if (document.querySelector(".modal-overlay, [role=menu], .sidebar-dropdown, .chat-search-overlay")) return;
      e.preventDefault();
      onEnd();
    };
    window.addEventListener("keydown", onKey);
    return () => window.removeEventListener("keydown", onKey);
  }, [onEnd]);


  const phase: VoiceComposerState["phase"] =
    mic === "error" ? "error"
    : mic === "starting" ? "starting"
    : speaking ? "speaking"
    : transcribing ? "transcribing"
    : hearing ? "hearing"
    : loading ? "working"
    : "listening";
  // One line, shown as the empty text box's placeholder: what voice mode is doing, or what went wrong.
  const voiceLoading = kokoro.state === "loading" && readVoicePrefs().engine === "kokoro";
  const status =
    phase === "error" ? (micError ?? "The microphone stopped.")
    : phase === "starting" ? "Starting the microphone…"
    : phase === "speaking" ? (systemVoice ? "Speaking… press Stop to interrupt" : "Speaking…")
    : phase === "transcribing" ? "Transcribing…"
    : phase === "working" ? "Working…"
    : notice ? notice
    : voiceLoading ? `Listening… (getting the voice ready${kokoro.progress > 0 && kokoro.progress < 0.995 ? `, ${Math.round(kokoro.progress * 100)}%` : ""})`
    : prompt && !loading ? "Listening for your answer…"
    : "Listening…";
  // The user's words so far take that line while they speak and while the final pass runs: the newest words, cut
  // from the start so it stays one line.
  const showWords = Boolean(interim) && (phase === "hearing" || phase === "transcribing");
  const wordsShown = window.innerWidth < 768 ? WORDS_SHOWN_PHONE : WORDS_SHOWN;
  const words = interim ?? "";
  const caption = showWords ? (words.length > wordsShown ? `…${words.slice(-wordsShown).trimStart()}` : words) : status;
  const waveTone: WaveTone =
    phase === "hearing" ? "user"
    : phase === "listening" ? "idle"
    : phase === "speaking" ? "rye"
    : phase === "transcribing" || phase === "working" || phase === "starting" ? "busy"
    : "off";
  waveToneRef.current = waveTone;

  // Tell the composer what to show; null when voice mode goes away.
  const stopSpeaking = useCallback(() => {
    speakerRef.current?.stop();
    silenceRef.current();
  }, []);
  useEffect(() => {
    onState({ phase, caption, words: showWords, tone: waveTone, levels: waveLevels, speaking, stopSpeaking });
  }, [onState, phase, caption, showWords, waveTone, waveLevels, speaking, stopSpeaking]);
  useEffect(() => () => onState(null), [onState]);

  // Nothing is drawn here: the composer shows voice mode (MessageInput's `voice`). Screen readers get the status.
  return (
    <span className="attach-sr-only" role="status" aria-live="polite">{showWords ? "" : status}</span>
  );
}
