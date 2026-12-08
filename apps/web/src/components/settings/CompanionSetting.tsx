import React from "react";
import { COMPANION_CHOICES, setCompanion, useCompanion, type CompanionChoice } from "../../utils/companionPrefs";

/** Settings → Advanced → Companion: the animal that walks along the message box, or none (the default). */
export default function CompanionSetting() {
  const companion = useCompanion();
  return (
    <section className="settings-section" aria-labelledby="settings-companion-title">
      <div className="settings-section-head">
        <h3 className="settings-section-title" id="settings-companion-title">Companion</h3>
      </div>
      <div className="settings-task-list">
        <div className="settings-task">
          <label className="settings-task-text" htmlFor="settings-companion">
            <span className="settings-task-name">Animal</span>
            <span className="settings-task-desc">A small animal walks along the top of the message box. Hover over it to pet it.</span>
          </label>
          <div className="settings-decision-control">
            <select
              id="settings-companion"
              className="settings-select"
              value={companion}
              onChange={(e) => setCompanion(e.target.value as CompanionChoice)}
            >
              {COMPANION_CHOICES.map((c) => (
                <option key={c.key} value={c.key}>{c.name}</option>
              ))}
            </select>
          </div>
        </div>
      </div>
    </section>
  );
}
