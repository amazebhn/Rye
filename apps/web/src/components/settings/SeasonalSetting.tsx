import React from "react";
import { BULB_STYLES, BULBS, type BulbStyle } from "../seasonal/bulbs";
import { setBulbStyle, setSeasonalOn, useBulbStyle, useSeasonalOn, useUserTimeZone } from "../seasonal/prefs";
import { seasonalSummary } from "../seasonal/seasons";
import SelectMenu from "../shared/SelectMenu";

/**
 * Settings → Advanced → Seasonal decorations: the little pixel lights (or bats) under the chat header, on by default,
 * per browser; and which bulbs hang on the Christmas string (also changed by clicking a bulb).
 */
export default function SeasonalSetting() {
  const on = useSeasonalOn();
  const bulb = useBulbStyle();
  const timeZone = useUserTimeZone();
  return (
    <section className="settings-section" aria-labelledby="settings-seasonal-title">
      <div className="settings-section-head">
        <h3 className="settings-section-title" id="settings-seasonal-title">Seasonal decorations</h3>
      </div>
      <div className="settings-task-list">
        <div className="settings-task">
          <label className="settings-task-text" htmlFor="settings-seasonal">
            <span className="settings-task-name">Holiday decorations</span>
            <span className="settings-task-desc">
              Small pixel decorations under the chat header for the holidays: bats for Halloween, a garland of lights
              from Dec 1 to Jan 6. They twinkle softly and never move. {seasonalSummary(Date.now(), timeZone)}
            </span>
          </label>
          <input
            id="settings-seasonal"
            type="checkbox"
            role="switch"
            className="settings-switch"
            checked={on}
            onChange={(e) => setSeasonalOn(e.target.checked)}
          />
        </div>
        <div className="settings-task">
          <div className="settings-task-text">
            <span className="settings-task-name" id="settings-seasonal-bulb-label">Bulbs</span>
            <span className="settings-task-desc">The lights on the Christmas garland. Clicking a bulb also hangs the next style.</span>
          </div>
          <div className="settings-decision-control">
            <SelectMenu<BulbStyle>
              id="settings-seasonal-bulb"
              value={bulb}
              disabled={!on}
              onChange={setBulbStyle}
              label="Bulbs"
              labelledBy="settings-seasonal-bulb-label"
              options={BULB_STYLES.map((style) => ({ value: style, label: BULBS[style].label }))}
            />
          </div>
        </div>
      </div>
    </section>
  );
}
