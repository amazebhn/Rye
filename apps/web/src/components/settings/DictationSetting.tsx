import React, { useCallback, useEffect, useState } from "react";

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
}

const OTHER = "__other";

/**
 * Settings → Advanced → Dictation: the Whisper model the mic and voice mode transcribe with (`GET /speech/`,
 * `PUT /speech/model`). Kept by the server, not per browser. Choosing a model starts loading it straight away,
 * downloading it first when it isn't on this computer; the row says how that is going.
 */
export default function DictationSetting() {
  const [status, setStatus] = useState<SpeechStatus | null>(null);
  const [error, setError] = useState<string | null>(null);
  const [saving, setSaving] = useState(false);
  const [other, setOther] = useState<string | null>(null);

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
            <select
              className="settings-select"
              value={selectValue}
              disabled={disabled}
              aria-label="Dictation model"
              onChange={(e) => {
                const value = e.target.value;
                if (value === OTHER) setOther(known ? "" : status?.model ?? "");
                else void choose(value);
              }}
            >
              {status?.models.map((m) => (
                <option key={m.id} value={m.id}>
                  {m.label} · {m.downloaded ? "downloaded" : m.size}
                </option>
              ))}
              <option value={OTHER}>{known || !status ? "Other model…" : `Other: ${status.model}`}</option>
            </select>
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
      </div>
      {error && <p className="settings-decision-status is-missing" role="alert">{error}</p>}
    </section>
  );
}
