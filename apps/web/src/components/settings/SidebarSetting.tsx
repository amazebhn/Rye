import React from "react";
import { SIDEBAR_NOTES_CHOICES, setSidebarNotesMode, useSidebarNotesMode, type SidebarNotesMode } from "../../utils/sidebarNotes";
import { SIDEBAR_PAGES, setPagePinned, useUnpinnedPages } from "../../utils/sidebarNav";

/**
 * Settings → General → Sidebar: which pages are pinned (the rest are under More), and whether recent notes show in the
 * main sidebar, mixed in with chats or on their own.
 */
export default function SidebarSetting() {
  const mode = useSidebarNotesMode();
  const unpinned = useUnpinnedPages();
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
        <div className="settings-task">
          <div className="settings-task-text">
            <span className="settings-task-name" id="settings-sidebar-pages">Pages in the sidebar</span>
            <span className="settings-task-desc">
              {unpinned.size === 0
                ? "Every page is pinned. Unpin the ones you use less and they move under More."
                : `${SIDEBAR_PAGES.filter((p) => unpinned.has(p.key)).map((p) => p.name).join(", ")} ${unpinned.size === 1 ? "is" : "are"} under More.`}
            </span>
          </div>
        </div>
        {SIDEBAR_PAGES.map((page) => (
          <div className="settings-task settings-task--sub" key={page.key}>
            <label className="settings-task-text" htmlFor={`settings-sidebar-page-${page.key}`}>
              <span className="settings-task-name">{page.name}</span>
            </label>
            <input
              id={`settings-sidebar-page-${page.key}`}
              type="checkbox"
              role="switch"
              className="settings-switch"
              checked={!unpinned.has(page.key)}
              aria-describedby="settings-sidebar-pages"
              onChange={(e) => setPagePinned(page.key, e.target.checked)}
            />
          </div>
        ))}
      </div>
    </section>
  );
}
