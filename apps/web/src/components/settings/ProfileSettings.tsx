import React, { useEffect, useMemo, useState } from "react";
import { saveProfile, useUserProfile, type TimeFormat, type Tone, type UserProfile } from "../../utils/profile";
import { systemTimeZone, timeZones } from "../../utils/clock";
import SelectMenu, { type SelectOption } from "../shared/SelectMenu";

/**
 * The time zone menu's rows: Automatic, then each zone under its region ("London" under "Europe"), shown on the
 * trigger in full ("Europe/London") and found by either.
 */
function timeZoneOptions(zones: string[], here: string): SelectOption[] {
  const spaced = (z: string) => z.replace(/_/g, " ");
  return [
    { value: "", label: `Automatic (${spaced(here)})` },
    ...zones.map((z) => {
      const slash = z.indexOf("/");
      return slash < 0
        ? { value: z, label: spaced(z), group: "Other" }
        : { value: z, label: spaced(z.slice(slash + 1)), triggerLabel: spaced(z), group: z.slice(0, slash), keywords: z };
    }),
  ];
}

type SaveStatus = "idle" | "saving" | "saved";

const USER_NAME_MAX = 60;
const TONE_NOTE_MAX = 300;

const TIME_FORMATS: Array<{ key: TimeFormat; name: string }> = [
  { key: "auto", name: "Automatic" },
  { key: "12h", name: "12-hour" },
  { key: "24h", name: "24-hour" },
];

const TONES: Array<{ key: Tone; name: string; desc: string }> = [
  { key: "default", name: "Default", desc: "Rye's usual: clear and direct, with detail where it helps." },
  { key: "concise", name: "Concise", desc: "The answer first, little preamble, brief unless you ask for more." },
  { key: "detailed", name: "Detailed", desc: "Thorough answers with the reasoning, detail and caveats." },
  { key: "friendly", name: "Friendly", desc: "Warm and conversational." },
  { key: "formal", name: "Formal", desc: "Formal and professional." },
];

/**
 * Settings → Profile: who you are to Rye. Your name, your time zone and clock (every time in the app and the clock the
 * agent is given follow them), and how agents should talk to you (a tone, plus a note in your own words). Everything
 * here goes into every agent's system prompt, so it changes only when you change it. Each field saves on its own: a
 * choice at once, text when the field loses focus or on Enter.
 */
export default function ProfileSettings({ onStatus }: { onStatus: (status: SaveStatus) => void }) {
  const profile = useUserProfile();
  const [status, setStatus] = useState<SaveStatus>("idle");
  const [error, setError] = useState<string | null>(null);
  const [name, setName] = useState<string | null>(null);
  const [note, setNote] = useState<string | null>(null);
  const zones = useMemo(timeZones, []);
  const here = useMemo(systemTimeZone, []);

  useEffect(() => {
    if (status !== "saved") return;
    const timer = window.setTimeout(() => setStatus("idle"), 1800);
    return () => window.clearTimeout(timer);
  }, [status]);
  useEffect(() => { onStatus(status); }, [status, onStatus]);
  useEffect(() => () => onStatus("idle"), [onStatus]);

  async function save(patch: Partial<UserProfile>, after?: () => void) {
    setStatus("saving");
    setError(null);
    try {
      await saveProfile(patch);
      after?.();
      setStatus("saved");
    } catch (err) {
      setError(err instanceof Error ? err.message : String(err));
      setStatus("idle");
    }
  }

  const saveName = () => {
    if (name === null) return;
    if (name.trim() === profile.name) return setName(null);
    void save({ name }, () => setName(null));
  };
  const saveNote = () => {
    if (note === null) return;
    if (note.trim() === profile.toneNote) return setNote(null);
    void save({ toneNote: note }, () => setNote(null));
  };

  const disabled = !profile.loaded;
  const tone = TONES.find((t) => t.key === profile.tone) ?? TONES[0];
  // A zone saved on another computer that this browser doesn't list still shows, as itself.
  const zoneList = profile.timeZone && !zones.includes(profile.timeZone) ? [profile.timeZone, ...zones] : zones;
  const zoneOptions = useMemo(() => timeZoneOptions(zoneList, here), [zoneList, here]);

  return (
    <>
      <section className="settings-section" aria-labelledby="settings-profile-title">
        <div className="settings-section-head">
          <h3 className="settings-section-title" id="settings-profile-title">You</h3>
        </div>
        <div className="settings-task-list">
          <form className="settings-task settings-profile" onSubmit={(e) => { e.preventDefault(); saveName(); }}>
            <label className="settings-task-text" htmlFor="settings-user-name">
              <span className="settings-task-name">Your name</span>
              <span className="settings-task-desc">Rye uses it to greet you and to know who it's talking to.</span>
            </label>
            <input
              id="settings-user-name"
              className="form-input"
              value={name ?? profile.name}
              maxLength={USER_NAME_MAX}
              placeholder={profile.loaded ? "Add your name" : "Loading…"}
              disabled={disabled}
              autoComplete="name"
              spellCheck={false}
              onChange={(e) => setName(e.target.value)}
              onBlur={saveName}
              onKeyDown={(e) => { if (e.key === "Escape" && name !== null) { setName(null); setError(null); } }}
            />
          </form>
        </div>
      </section>

      <section className="settings-section" aria-labelledby="settings-time-title">
        <div className="settings-section-head">
          <h3 className="settings-section-title" id="settings-time-title">Time</h3>
          <p className="settings-section-desc">How times are shown across Rye, and the clock agents are given.</p>
        </div>
        <div className="settings-task-list">
          <div className="settings-task">
            <div className="settings-task-text">
              <span className="settings-task-name" id="settings-time-zone-label">Time zone</span>
              <span className="settings-task-desc">Automatic uses this computer's: {here.replace(/_/g, " ")}.</span>
            </div>
            <div className="settings-decision-control">
              <SelectMenu
                id="settings-time-zone"
                value={profile.timeZone}
                disabled={disabled}
                onChange={(v) => void save({ timeZone: v })}
                label="Time zone"
                labelledBy="settings-time-zone-label"
                findPlaceholder="Find a time zone"
                options={zoneOptions}
              />
            </div>
          </div>
          <div className="settings-task">
            <div className="settings-task-text">
              <span className="settings-task-name" id="settings-time-format-label">Clock</span>
              <span className="settings-task-desc">
                {profile.timeFormat === "auto" ? "Automatic follows your language settings." : profile.timeFormat === "24h" ? "Times read 14:30." : "Times read 2:30 PM."}
              </span>
            </div>
            <div className="sop-diff-tabs" role="radiogroup" aria-labelledby="settings-time-format-label">
              {TIME_FORMATS.map((f) => (
                <button
                  key={f.key}
                  type="button"
                  role="radio"
                  aria-checked={profile.timeFormat === f.key}
                  className={`sop-diff-tab${profile.timeFormat === f.key ? " active" : ""}`}
                  disabled={disabled}
                  onClick={() => void save({ timeFormat: f.key })}
                >
                  {f.name}
                </button>
              ))}
            </div>
          </div>
        </div>
      </section>

      <section className="settings-section" aria-labelledby="settings-tone-title">
        <div className="settings-section-head">
          <h3 className="settings-section-title" id="settings-tone-title">How agents talk to you</h3>
          <p className="settings-section-desc">Applies to Rye and every agent.</p>
        </div>
        <div className="settings-task-list">
          <div className="settings-task">
            <div className="settings-task-text">
              <span className="settings-task-name" id="settings-tone-label">Tone</span>
              <span className="settings-task-desc">{tone.desc}</span>
            </div>
            <div className="settings-decision-control">
              <SelectMenu<Tone>
                id="settings-tone"
                value={profile.tone}
                disabled={disabled}
                onChange={(v) => void save({ tone: v })}
                label="Tone"
                labelledBy="settings-tone-label"
                menuClassName="settings-tone-menu"
                options={TONES.map((t) => ({ value: t.key, label: t.name, description: t.desc }))}
              />
            </div>
          </div>
          <div className="settings-task settings-task--stacked">
            <label className="settings-task-text" htmlFor="settings-tone-note">
              <span className="settings-task-name">Anything else</span>
              <span className="settings-task-desc">In your own words, for example "no emoji" or "explain SQL you write". Saved when you leave the field.</span>
            </label>
            <textarea
              id="settings-tone-note"
              className="form-input settings-tone-note"
              rows={2}
              value={note ?? profile.toneNote}
              maxLength={TONE_NOTE_MAX}
              placeholder={profile.loaded ? "Optional" : "Loading…"}
              disabled={disabled}
              onChange={(e) => setNote(e.target.value)}
              onBlur={saveNote}
              onKeyDown={(e) => {
                if (e.key === "Enter" && !e.shiftKey) { e.preventDefault(); saveNote(); }
                if (e.key === "Escape" && note !== null) { setNote(null); setError(null); }
              }}
            />
          </div>
        </div>
      </section>
      {error && <p className="settings-decision-status is-missing" role="alert">{error}</p>}
    </>
  );
}
