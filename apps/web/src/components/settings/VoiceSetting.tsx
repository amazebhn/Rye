import React, { useEffect, useState } from "react";
import { formatModelName } from "../../utils/modelNames";
import SelectMenu from "../shared/SelectMenu";
import {
  fetchTierModels,
  KOKORO_VOICES,
  SPEEDS,
  setVoicePrefs,
  useVoicePrefs,
  VOICE_MODEL_CHOICES,
  VOICE_PAUSE_MS,
  VOICE_PAUSES,
  type VoiceEngine,
  type VoiceModelChoice,
} from "../../voice/prefs";

const ENGINES: Array<{ key: VoiceEngine; name: string }> = [
  { key: "kokoro", name: "Kokoro" },
  { key: "system", name: "System" },
];

/** Settings → Advanced → Voice: how voice mode sounds in this browser (kept in localStorage). */
export default function VoiceSetting() {
  const prefs = useVoicePrefs();
  // The models behind the tiers, named in the Model menu.
  const [tiers, setTiers] = useState<Partial<Record<VoiceModelChoice, string>>>({});
  useEffect(() => {
    let cancelled = false;
    void fetchTierModels()
      .then((t) => {
        if (!cancelled) setTiers(t);
      })
      .catch(() => undefined);
    return () => {
      cancelled = true;
    };
  }, []);
  return (
    <section className="settings-section" aria-labelledby="settings-voice-title">
      <div className="settings-section-head">
        <h3 className="settings-section-title" id="settings-voice-title">Voice</h3>
        <p className="settings-section-desc">How voice mode answers and sounds. Set per browser.</p>
      </div>
      <div className="settings-task-list">
        <div className="settings-task">
          <div className="settings-task-text">
            <span className="settings-task-name">Model</span>
            <span className="settings-task-desc">
              Voice turns are the same agent with the same tools; a faster model starts speaking sooner.
            </span>
          </div>
          {/* The same control box as the decision model rows: 260px beside the label, full width under it on a phone. */}
          <div className="settings-decision-control">
            <SelectMenu<VoiceModelChoice>
              value={prefs.model}
              onChange={(v) => setVoicePrefs({ model: v })}
              label="Voice mode model"
              options={VOICE_MODEL_CHOICES.map((choice) => {
                if (choice === "chat") return { value: choice, label: "Same as chat" };
                const name = `${choice === "low" ? "Low" : "Medium"} tier`;
                const model = tiers[choice] ? formatModelName(tiers[choice]!) : undefined;
                return { value: choice, label: name, detail: model, triggerLabel: model ? `${name} · ${model}` : undefined };
              })}
            />
          </div>
        </div>
        <div className="settings-task">
          <div className="settings-task-text">
            <span className="settings-task-name" id="settings-voice-engine-label">Engine</span>
            <span className="settings-task-desc">
              {prefs.engine === "kokoro"
                ? "Kokoro runs in this browser. It downloads once (about 90 MB, more with WebGPU); the system voice speaks until it's ready."
                : "Your system's own voices. Nothing to download."}
            </span>
          </div>
          <div className="sop-diff-tabs" role="radiogroup" aria-labelledby="settings-voice-engine-label">
            {ENGINES.map((e) => (
              <button
                key={e.key}
                type="button"
                role="radio"
                aria-checked={prefs.engine === e.key}
                className={`sop-diff-tab${prefs.engine === e.key ? " active" : ""}`}
                onClick={() => setVoicePrefs({ engine: e.key })}
              >
                {e.name}
              </button>
            ))}
          </div>
        </div>
        <div className="settings-task">
          <div className="settings-task-text">
            <span className="settings-task-name" id="settings-voice-pause-label">Pause before replying</span>
            <span className="settings-task-desc">
              How long a silence ends your turn. Quick replies sooner but may cut in when you pause mid-thought.
            </span>
          </div>
          <div className="sop-diff-tabs" role="radiogroup" aria-labelledby="settings-voice-pause-label">
            {VOICE_PAUSES.map((p) => (
              <button
                key={p.key}
                type="button"
                role="radio"
                aria-checked={prefs.pause === p.key}
                className={`sop-diff-tab${prefs.pause === p.key ? " active" : ""}`}
                onClick={() => setVoicePrefs({ pause: p.key })}
                title={`${VOICE_PAUSE_MS[p.key] / 1000} s of silence`}
              >
                {p.name}
              </button>
            ))}
          </div>
        </div>
        <div className="settings-task">
          <label className="settings-task-text" htmlFor="settings-voice-fillers">
            <span className="settings-task-name">Fillers while working</span>
            <span className="settings-task-desc">
              A short "One sec." when a reply starts with a tool or nothing has been said after a couple of seconds.
            </span>
          </label>
          <input
            id="settings-voice-fillers"
            type="checkbox"
            role="switch"
            className="settings-switch"
            checked={prefs.fillers}
            onChange={(e) => setVoicePrefs({ fillers: e.target.checked })}
          />
        </div>
        <div className="settings-task">
          <div className="settings-task-text">
            <span className="settings-task-name">Voice</span>
            <span className="settings-task-desc">One of Kokoro's voices.</span>
          </div>
          <div className="settings-decision-control">
            <SelectMenu
              value={prefs.voice}
              onChange={(v) => setVoicePrefs({ voice: v })}
              disabled={prefs.engine !== "kokoro"}
              label="Kokoro voice"
              findPlaceholder="Find a voice"
              options={KOKORO_VOICES.map((v) => ({
                value: v.id,
                label: v.name,
                group: v.accent,
                detail: v.gender,
                triggerLabel: `${v.name} · ${v.accent} ${v.gender.toLowerCase()}`,
              }))}
            />
          </div>
        </div>
        <div className="settings-task">
          <div className="settings-task-text">
            <span className="settings-task-name" id="settings-voice-speed">Speed</span>
          </div>
          <div className="settings-decision-control">
            <SelectMenu
              value={String(prefs.speed)}
              onChange={(v) => setVoicePrefs({ speed: Number(v) })}
              label="Speaking speed"
              labelledBy="settings-voice-speed"
              options={SPEEDS.map((s) => ({ value: String(s), label: s === 1 ? "Normal" : `${s}×` }))}
            />
          </div>
        </div>
      </div>
    </section>
  );
}
