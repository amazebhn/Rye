import React, { useEffect, useState } from "react";
import {
  SHORTCUTS,
  readShortcut,
  setShortcut,
  shortcutKeys,
  shortcutLabel,
  shortcutWarning,
  specFromEvent,
  useShortcut,
  type ShortcutId,
} from "../../utils/shortcuts";

/** Settings → General → Keyboard shortcuts: Rye's shortcuts, changeable per browser (utils/shortcuts.ts). */
export default function ShortcutsSetting() {
  return (
    <section className="settings-section" aria-labelledby="settings-shortcuts-title">
      <div className="settings-section-head">
        <h3 className="settings-section-title" id="settings-shortcuts-title">Keyboard shortcuts</h3>
        <p className="settings-section-desc">Change one that clashes with your browser or an extension. Set per browser.</p>
      </div>
      <div className="settings-task-list">
        {SHORTCUTS.map((s) => (
          <ShortcutRow key={s.id} id={s.id} name={s.name} desc={s.desc} fallback={s.fallback} />
        ))}
      </div>
    </section>
  );
}

function ShortcutRow({ id, name, desc, fallback }: { id: ShortcutId; name: string; desc: string; fallback: string | null }) {
  const spec = useShortcut(id);
  const [recording, setRecording] = useState(false);
  const [message, setMessage] = useState<{ kind: "error" | "warning"; text: string } | null>(null);

  // While recording, the next key combination (with a modifier, or a function key) becomes the shortcut; Escape cancels.
  useEffect(() => {
    if (!recording) return;
    const onKey = (e: KeyboardEvent) => {
      e.preventDefault();
      e.stopPropagation();
      if (e.key === "Escape" && !e.metaKey && !e.ctrlKey && !e.altKey && !e.shiftKey) {
        setRecording(false);
        setMessage(null);
        return;
      }
      const result = specFromEvent(e);
      if ("wait" in result) return;
      if ("error" in result) {
        setMessage({ kind: "error", text: result.error });
        return;
      }
      const warning = shortcutWarning(id, result.spec);
      setShortcut(id, result.spec);
      setRecording(false);
      setMessage(warning ? { kind: "warning", text: warning } : null);
    };
    // Capture, so the shortcut being recorded doesn't also run (or reach the page's own listeners).
    window.addEventListener("keydown", onKey, true);
    return () => window.removeEventListener("keydown", onKey, true);
  }, [recording, id]);

  const keys = shortcutKeys(spec);
  const isDefault = spec === fallback;
  const nameId = `settings-shortcut-${id}`;
  return (
    <div className="settings-task settings-shortcut">
      <div className="settings-task-text">
        <span className="settings-task-name" id={nameId}>{name}</span>
        <span className="settings-task-desc">{desc}</span>
        {message && (
          <span className={`settings-decision-status ${message.kind === "error" ? "is-missing" : "is-warning"}`} role="status">
            {message.text}
          </span>
        )}
      </div>
      <div className="settings-shortcut-control">
        <span className="settings-shortcut-keys" aria-live="polite" aria-label={recording ? "Press the new shortcut" : keys.length ? `Shortcut: ${shortcutLabel(spec)}` : "Off"}>
          {recording ? (
            <span className="settings-shortcut-recording">Press keys…</span>
          ) : keys.length ? (
            keys.map((k, i) => <kbd key={i} className="settings-kbd">{k}</kbd>)
          ) : (
            <span className="settings-shortcut-off">Off</span>
          )}
        </span>
        <button
          type="button"
          className="settings-reset"
          aria-describedby={nameId}
          onClick={() => {
            setMessage(null);
            setRecording((r) => !r);
          }}
        >
          {recording ? "Cancel" : "Change"}
        </button>
        <button
          type="button"
          className="settings-reset"
          aria-describedby={nameId}
          disabled={isDefault && !recording}
          onClick={() => {
            setRecording(false);
            setMessage(null);
            setShortcut(id, undefined);
            const back = readShortcut(id);
            const warning = back ? shortcutWarning(id, back) : null;
            if (warning) setMessage({ kind: "warning", text: warning });
          }}
        >
          Reset
        </button>
        <button
          type="button"
          className="settings-reset"
          aria-describedby={nameId}
          disabled={!spec && !recording}
          onClick={() => {
            setRecording(false);
            setMessage(null);
            setShortcut(id, null);
          }}
        >
          Off
        </button>
      </div>
    </div>
  );
}
