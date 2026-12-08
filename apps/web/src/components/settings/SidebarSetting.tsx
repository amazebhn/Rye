import React from "react";
import { SIDEBAR_NOTES_CHOICES, setSidebarNotesMode, useSidebarNotesMode, type SidebarNotesMode } from "../../utils/sidebarNotes";

/** Settings → General → Sidebar: whether recent notes show in the main sidebar, mixed in with chats or on their own. */
export default function SidebarSetting() {
  const mode = useSidebarNotesMode();
  return (
    <section className="settings-section" aria-labelledby="settings-sidebar-title">
      <div className="settings-section-head">
        <h3 className="settings-section-title" id="settings-sidebar-title">Sidebar</h3>
      </div>
      <div className="settings-task-list">
        <div className="settings-task">
          <label className="settings-task-text" htmlFor="settings-sidebar-notes">
            <span className="settings-task-name">Notes in the sidebar</span>
            <span className="settings-task-desc">
              {mode === "mixed"
                ? "Notes you've opened or edited lately sit among your chats, by date."
                : mode === "separate"
                  ? "Your latest notes get a section of their own above Chats."
                  : "Show the notes you've worked on lately in the sidebar, among your chats or on their own."}
            </span>
          </label>
          <div className="settings-decision-control">
            <select
              id="settings-sidebar-notes"
              className="settings-select"
              value={mode}
              onChange={(e) => setSidebarNotesMode(e.target.value as SidebarNotesMode)}
            >
              {SIDEBAR_NOTES_CHOICES.map((c) => (
                <option key={c.key} value={c.key}>{c.name}</option>
              ))}
            </select>
          </div>
        </div>
      </div>
    </section>
  );
}
