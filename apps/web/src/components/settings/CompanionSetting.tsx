import React from "react";
import { COMPANION_CHOICES, setCompanion, useCompanion, type CompanionChoice } from "../../utils/companionPrefs";
import SelectMenu from "../shared/SelectMenu";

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
          <div className="settings-task-text">
            <span className="settings-task-name" id="settings-companion-label">Animal</span>
            <span className="settings-task-desc">A small animal walks along the top of the message box. Hover over it to pet it.</span>
          </div>
          <div className="settings-decision-control">
            <SelectMenu<CompanionChoice>
              id="settings-companion"
              value={companion}
              onChange={setCompanion}
              label="Animal"
              labelledBy="settings-companion-label"
              options={COMPANION_CHOICES.map((c) => ({ value: c.key, label: c.name }))}
            />
          </div>
        </div>
      </div>
    </section>
  );
}
