import React, { useMemo, useState } from "react";
import { firstOpenStep, setupSteps, stepsDoneLine, type SetupCheck, type SetupGroup, type SetupStepId } from "@rye/shared";
import { usePulls, useSetup } from "../../utils/setupApi";
import { openAppPath, WELCOME_PATH } from "../../utils/routes";
import { SetupChecklist } from "./SetupChecklist";
import { CheckRow } from "./SetupParts";
import "../../styles/setup.css";

// Settings → Setup (docs/design/onboarding.md §4.4): the first run's six steps as a settings page, then every check
// with its fix. Checked again when the window is focused or shown (useSetup's sync refresh), like Tools.

const GROUPS: { id: SetupGroup; title: string }[] = [
  { id: "providers", title: "Models" },
  { id: "ollama", title: "Ollama" },
  { id: "models", title: "Models on this computer" },
  { id: "connections", title: "Databases" },
  { id: "config", title: "Settings file" },
];

export default function SetupSection() {
  const { overview, error, checking, refresh } = useSetup();
  const pulls = usePulls();
  const steps = useMemo(() => (overview ? setupSteps(overview) : []), [overview]);
  const [open, setOpen] = useState<SetupStepId | null | undefined>(undefined);
  const shownOpen = open === undefined ? (overview ? firstOpenStep(steps.filter((s) => s.state === "open")) : null) : open;
  const byGroup = (g: SetupGroup): SetupCheck[] => overview?.checks.filter((c) => c.group === g) ?? [];
  return (
    <div className="settings-body setup-settings">
      <section className="settings-section" aria-labelledby="settings-setup-title">
        <div className="settings-section-head setup-settings-head">
          <div>
            <h3 className="settings-section-title" id="settings-setup-title">Setup</h3>
            <p className="settings-section-desc">{overview ? `${stepsDoneLine(steps)}. ` : ""}What Rye needs, whether it works, and how to fix what doesn't.</p>
          </div>
          <div className="setup-settings-actions">
            <button type="button" className="btn btn--ghost btn--sm setup-fix-btn" disabled={checking} onClick={() => void refresh()}>
              {checking ? "Checking…" : "Check again"}
            </button>
            <a
              className="btn btn--ghost btn--sm setup-fix-btn"
              href={`${WELCOME_PATH}?again=1`}
              onClick={(e) => {
                e.preventDefault();
                openAppPath(`${WELCOME_PATH}?again=1`);
              }}
            >
              Run setup again
            </a>
          </div>
        </div>
        {error && !overview && <p className="settings-section-desc">Couldn't check: {error}</p>}
        {overview ? <SetupChecklist overview={overview} open={shownOpen} onOpen={setOpen} /> : <div className="settings-task-list setup-steps setup-steps--loading" aria-busy="true" />}
      </section>

      {overview &&
        GROUPS.map((g) => {
          const checks = byGroup(g.id);
          if (checks.length === 0) return null;
          return (
            <section key={g.id} className="settings-section" aria-label={g.title}>
              <div className="settings-section-head">
                <h3 className="settings-section-title">{g.title}</h3>
              </div>
              <div className="settings-task-list">
                {checks.map((c) => (
                  <CheckRow key={c.id} check={c} pull={c.fix?.kind === "pull" ? pulls.get(c.fix.model) : undefined} />
                ))}
              </div>
            </section>
          );
        })}
    </div>
  );
}
