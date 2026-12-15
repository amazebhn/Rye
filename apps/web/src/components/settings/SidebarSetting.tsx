import React, { useRef } from "react";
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
          <div className="settings-task-text">
            <span className="settings-task-name" id="settings-sidebar-notes">Notes in the sidebar</span>
            <span className="settings-task-desc">
              {mode === "mixed"
                ? "Notes you've edited lately sit among your chats, by date."
                : mode === "separate"
                  ? "Your latest notes get a section of their own above Chats."
                  : "Recent notes, among your chats or in a section of their own."}
            </span>
          </div>
          <div className="settings-task-control">
            <NotesModeTabs mode={mode} />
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

/** Off / Mixed / Separate as the segmented control the theme row uses: arrows move and choose. */
function NotesModeTabs({ mode }: { mode: SidebarNotesMode }) {
  const groupRef = useRef<HTMLDivElement>(null);
  const onKeyDown = (event: React.KeyboardEvent<HTMLDivElement>) => {
    const count = SIDEBAR_NOTES_CHOICES.length;
    const index = SIDEBAR_NOTES_CHOICES.findIndex((c) => c.key === mode);
    let next = index;
    if (event.key === "ArrowRight" || event.key === "ArrowDown") next = (index + 1) % count;
    else if (event.key === "ArrowLeft" || event.key === "ArrowUp") next = (index + count - 1) % count;
    else if (event.key === "Home") next = 0;
    else if (event.key === "End") next = count - 1;
    else return;
    event.preventDefault();
    setSidebarNotesMode(SIDEBAR_NOTES_CHOICES[next].key);
    groupRef.current?.querySelectorAll<HTMLButtonElement>("button")[next]?.focus();
  };
  return (
    <div className="sop-diff-tabs" role="radiogroup" aria-labelledby="settings-sidebar-notes" ref={groupRef} onKeyDown={onKeyDown}>
      {SIDEBAR_NOTES_CHOICES.map((c) => {
        const checked = c.key === mode;
        return (
          <button
            key={c.key}
            type="button"
            role="radio"
            aria-checked={checked}
            tabIndex={checked ? 0 : -1}
            title={c.name}
            className={`sop-diff-tab${checked ? " active" : ""}`}
            onClick={() => setSidebarNotesMode(c.key)}
          >
            {c.short}
          </button>
        );
      })}
    </div>
  );
}
