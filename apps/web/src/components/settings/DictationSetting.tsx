import React, { useCallback, useEffect, useState } from "react";
import SelectMenu from "../shared/SelectMenu";

interface SttModel {
  id: string;
  label: string;
  note: string;
  size: string;
  downloaded: boolean;
}

interface SpeechStatus {
  stt: boolean;
  model: string;
  source: "settings" | "config" | "default";
  custom_command: boolean;
  state: "off" | "starting" | "ready" | "failed";
  downloaded: boolean;
  models: SttModel[];
  /** "Words to recognise" (older servers don't send it). */
  words?: string[];
  /** How many words Rye adds to the transcriber's prompt by itself, by source. */
  vocabulary?: { glossary: number; agents: number; connections: number; tasks: number };
}

const OTHER = "__other";

/** "12 glossary entries, 3 agents and 2 connections" (empty sources left out). */
function automaticWords(v: SpeechStatus["vocabulary"]): string {
  if (!v) return "";
  const parts = [
    v.glossary ? `${v.glossary} glossary ${v.glossary === 1 ? "entry" : "entries"}` : "",
    v.agents ? `${v.agents} ${v.agents === 1 ? "agent" : "agents"}` : "",
    v.connections ? `${v.connections} database ${v.connections === 1 ? "connection" : "connections"}` : "",
    v.tasks ? `${v.tasks} open ${v.tasks === 1 ? "task" : "tasks"}` : "",
  ].filter(Boolean);
  if (parts.length === 0) return "";
  return parts.length === 1 ? parts[0] : `${parts.slice(0, -1).join(", ")} and ${parts[parts.length - 1]}`;
}

/**
 * Settings → Advanced → Dictation: the Whisper model the mic and voice mode transcribe with (`GET /speech/`,
 * `PUT /speech/model`). Kept by the server, not per browser. Choosing a model starts loading it straight away,
 * downloading it first when it isn't on this computer; the row says how that is going. "Words to recognise"
 * (`PUT /speech/words`) are spellings given to the transcriber with every recording (speech/vocabulary.ts).
 */
export default function DictationSetting() {
  const [status, setStatus] = useState<SpeechStatus | null>(null);
  const [error, setError] = useState<string | null>(null);
  const [saving, setSaving] = useState(false);
  const [other, setOther] = useState<string | null>(null);
  /** The words field while it is being edited (null: shows what the server has). */
  const [words, setWords] = useState<string | null>(null);
  const [wordsSaved, setWordsSaved] = useState(false);

  const load = useCallback(async () => {
    try {
      const res = await fetch("/speech/");
      if (res.ok) setStatus((await res.json()) as SpeechStatus);
    } catch {
      /* the server is away; the section says so */
    }
  }, []);

  useEffect(() => {
    void load();
  }, [load]);

  // While a model loads (or downloads), check every couple of seconds until it's ready or has failed.
  useEffect(() => {
    if (status?.state !== "starting") return;
    const timer = window.setInterval(() => void load(), 2000);
    return () => window.clearInterval(timer);
  }, [status?.state, load]);

  const choose = async (model: string | null) => {
    setSaving(true);
    setError(null);
    try {
      const res = await fetch("/speech/model", {
        method: "PUT",
        headers: { "Content-Type": "application/json" },
        body: JSON.stringify({ model }),
      });
      const body = await res.json().catch(() => null);
      if (!res.ok) throw new Error(body?.error ?? `Couldn't save (${res.status}).`);
      setStatus(body as SpeechStatus);
      setOther(null);
    } catch (err) {
      setError(err instanceof Error ? err.message : String(err));
    } finally {
      setSaving(false);
    }
  };

  const savedWords = (status?.words ?? []).join(", ");
  const saveWords = async () => {
    if (words === null) return;
    if (words.trim() === savedWords) {
      setWords(null);
      return;
    }
    setError(null);
    try {
      const res = await fetch("/speech/words", {
        method: "PUT",
        headers: { "Content-Type": "application/json" },
        body: JSON.stringify({ words }),
      });
      const body = await res.json().catch(() => null);
      if (!res.ok) throw new Error(body?.error ?? `Couldn't save (${res.status}).`);
      setStatus(body as SpeechStatus);
      setWords(null);
      setWordsSaved(true);
    } catch (err) {
      setError(err instanceof Error ? err.message : String(err));
    }
  };
  const automatic = automaticWords(status?.vocabulary);

  const known = status?.models.find((m) => m.id === status.model);
  const selectValue = other !== null ? OTHER : status ? (known ? status.model : OTHER) : "";
  const disabled = !status || !status.stt || status.custom_command || saving;

  let desc: React.ReactNode;
  if (!status) desc = "Checking…";
  else if (status.custom_command) desc = "speech.stt_command is set in config.toml, so dictation runs that command and this choice isn't used.";
  else if (!status.stt) desc = "mlx_whisper isn't installed, so the mic uses your browser's speech recognition. Install it (pip install mlx-whisper) to choose a model.";
  else if (status.state === "starting") desc = status.downloaded ? "Loading the model…" : `Downloading the model (${known?.size ?? "a large file"}), then loading it. The mic uses it once it's ready.`;
  else if (status.state === "failed") desc = "The model didn't load. Recordings still work, a little slower each time. Check the model's name, or pick another.";
  else desc = known ? `${known.note}.${status.downloaded ? "" : ` Downloads ${known.size} the first time it's used.`}` : status.model;

  return (
    <section className="settings-section" aria-labelledby="settings-dictation-title">
      <div className="settings-section-head">
        <h3 className="settings-section-title" id="settings-dictation-title">Dictation</h3>
        <p className="settings-section-desc">Speech recognition for the mic and voice mode. Runs on this computer.</p>
      </div>
      <div className="settings-task-list">
        <div className="settings-task">
          <div className="settings-task-text">
            <span className="settings-task-name">Model</span>
            <span className="settings-task-desc" aria-live="polite">{desc}</span>
          </div>
          <div className="settings-decision-control">
            <SelectMenu
              value={selectValue}
              disabled={disabled}
              label="Dictation model"
              placeholder="Checking…"
              onChange={(value) => {
                if (value === OTHER) setOther(known ? "" : status?.model ?? "");
                else void choose(value);
              }}
              options={[
                ...(status?.models ?? []).map((m) => ({ value: m.id, label: m.label, detail: m.downloaded ? "downloaded" : m.size })),
                // The "custom…" entry: a model by name or path, in a row of its own below.
                { value: OTHER, label: known || !status ? "Other model…" : `Other: ${status.model}`, separated: true },
              ]}
            />
          </div>
        </div>
        {other !== null && (
          <form
            className="settings-task"
            onSubmit={(e) => {
              e.preventDefault();
              if (other.trim()) void choose(other.trim());
            }}
          >
            <label className="settings-task-text" htmlFor="settings-dictation-other">
              <span className="settings-task-name">Other model</span>
              <span className="settings-task-desc">A Whisper model converted for MLX, as owner/name on Hugging Face, or the full path to its folder.</span>
            </label>
            <div className="settings-decision-control settings-dictation-other">
              <input
                id="settings-dictation-other"
                className="form-input"
                value={other}
                placeholder="mlx-community/whisper-large-v3-mlx"
                spellCheck={false}
                autoComplete="off"
                onChange={(e) => setOther(e.target.value)}
                autoFocus
              />
              <button type="submit" className="btn btn--primary btn--sm" disabled={saving || !other.trim()}>Use</button>
              <button type="button" className="btn btn--ghost btn--sm" onClick={() => setOther(null)}>Cancel</button>
            </div>
          </form>
        )}
        <div className="settings-task settings-task--stacked">
          <label className="settings-task-text" htmlFor="settings-dictation-words">
            <span className="settings-task-name">Words to recognise</span>
            <span className="settings-task-desc">
              {status && !status.stt
                ? "Used once dictation runs on this computer; your browser's speech recognition doesn't take a word list."
                : status?.custom_command
                  ? "Given to speech.stt_command only where it has a {prompt} placeholder."
                  : `Names, acronyms and jargon, spelled the way you write them, separated by commas or lines.${automatic ? ` Rye also adds ${automatic}.` : ""} Saved when you leave the field.`}
              {wordsSaved && words === null && " Saved."}
            </span>
          </label>
          <textarea
            id="settings-dictation-words"
            className="form-input settings-tone-note"
            rows={2}
            value={words ?? savedWords}
            placeholder={status ? "For example: Kubernetes, ETL, Postgres, Jibbles" : "Loading…"}
            spellCheck={false}
            disabled={!status || !status.stt}
            onChange={(e) => {
              setWords(e.target.value);
              setWordsSaved(false);
            }}
            onBlur={() => void saveWords()}
            onKeyDown={(e) => {
              if (e.key === "Escape" && words !== null) setWords(null);
            }}
          />
        </div>
      </div>
      {error && <p className="settings-decision-status is-missing" role="alert">{error}</p>}
    </section>
  );
}
