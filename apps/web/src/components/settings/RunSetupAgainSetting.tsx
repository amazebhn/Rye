import React from "react";
import { openAppPath, WELCOME_PATH } from "../../utils/routes";

/**
 * Settings → Advanced → Setup (docs/design/onboarding.md §5.12): the welcome and checklist again, offering only what
 * is missing or new. Opening it changes nothing; the first-run state stays as it is.
 */
export default function RunSetupAgainSetting() {
  const href = `${WELCOME_PATH}?again=1`;
  return (
    <section className="settings-section" aria-labelledby="settings-setup-again-title">
      <div className="settings-section-head">
        <h3 className="settings-section-title" id="settings-setup-again-title">Setup</h3>
      </div>
      <div className="settings-task-list">
        <div className="settings-task">
          <span className="settings-task-text">
            <span className="settings-task-name">Run setup again</span>
            <span className="settings-task-desc">Go through the welcome and checklist again. Only what's missing or new is offered.</span>
          </span>
          <a
            className="btn btn--ghost btn--sm"
            href={href}
            onClick={(e) => {
              e.preventDefault();
              openAppPath(href);
            }}
          >
            Run setup again
          </a>
        </div>
      </div>
    </section>
  );
}
