import React from "react";
import { setSearchTaskComments, useSearchTaskComments } from "../../utils/tasksApi";
import { shortcutLabel } from "../../utils/shortcuts";

/**
 * Settings → General → Search: what the search dialog (⌘K) looks through. Kept in this browser, like the other
 * General choices that change only how this browser shows things. The models behind search are on the Search page.
 */
export default function SearchSetting() {
  const comments = useSearchTaskComments();
  return (
    <section className="settings-section" aria-labelledby="settings-search-dialog-title">
      <div className="settings-section-head">
        <h3 className="settings-section-title" id="settings-search-dialog-title">Search dialog</h3>
        <p className="settings-section-desc">What the search dialog ({shortcutLabel("Mod+K")}) looks through.</p>
      </div>
      <div className="settings-task-list">
        <div className="settings-task">
          <label className="settings-task-text" htmlFor="settings-search-task-comments">
            <span className="settings-task-name">Search task comments</span>
            <span className="settings-task-desc">
              Also find tasks by what you and agents wrote in their comments. A task found that way shows the comment's line.
            </span>
          </label>
          <input
            id="settings-search-task-comments"
            type="checkbox"
            role="switch"
            className="settings-switch"
            checked={comments}
            onChange={(e) => setSearchTaskComments(e.target.checked)}
          />
        </div>
      </div>
    </section>
  );
}
