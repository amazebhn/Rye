import React, { useRef } from "react";
import { setStripedRows, setTableCopyFormat, useStripedRows, useTableCopyFormat } from "../../utils/tablePrefs";
import { TABLE_COPY_FORMATS } from "../../utils/tableCopy";

/**
 * Settings → General → Appearance, rows in the Appearance card under the theme and accent: striped table rows, and the
 * format a table's copy button writes (utils/tableCopy.ts), as the same segmented control as the theme's.
 */
export default function TableSetting() {
  const striped = useStripedRows();
  return (
    <>
      <div className="settings-task">
        <div className="settings-task-text">
          <span className="settings-task-name" id="table-stripes-label">Striped table rows</span>
          <span className="settings-task-desc">Shade every other row in tables, full-screen results and query output.</span>
        </div>
        <input
          type="checkbox"
          role="switch"
          className="settings-switch"
          checked={striped}
          onChange={(e) => setStripedRows(e.target.checked)}
          aria-labelledby="table-stripes-label"
        />
      </div>
      <CopyFormatRow />
    </>
  );
}

function CopyFormatRow() {
  const format = useTableCopyFormat();
  const groupRef = useRef<HTMLDivElement>(null);

  // Radio-group keys, as the theme row: arrows move and choose, only the chosen option is in the tab order.
  const onKeyDown = (event: React.KeyboardEvent<HTMLDivElement>) => {
    const count = TABLE_COPY_FORMATS.length;
    const index = TABLE_COPY_FORMATS.findIndex((option) => option.value === format);
    let next = index;
    if (event.key === "ArrowRight" || event.key === "ArrowDown") next = (index + 1) % count;
    else if (event.key === "ArrowLeft" || event.key === "ArrowUp") next = (index + count - 1) % count;
    else if (event.key === "Home") next = 0;
    else if (event.key === "End") next = count - 1;
    else return;
    event.preventDefault();
    setTableCopyFormat(TABLE_COPY_FORMATS[next].value);
    groupRef.current?.querySelectorAll<HTMLButtonElement>("button")[next]?.focus();
  };

  return (
    <div className="settings-task">
      <div className="settings-task-text">
        <span className="settings-task-name" id="table-copy-label">Copy tables as</span>
        <span className="settings-task-desc">What a table's copy button gives you. Tabs paste into a spreadsheet's cells.</span>
      </div>
      <div className="settings-task-control">
        <div className="sop-diff-tabs" role="radiogroup" aria-labelledby="table-copy-label" ref={groupRef} onKeyDown={onKeyDown}>
          {TABLE_COPY_FORMATS.map(({ value, label, name }) => {
            const checked = value === format;
            return (
              <button
                key={value}
                type="button"
                role="radio"
                aria-checked={checked}
                aria-label={label === name ? undefined : name[0].toUpperCase() + name.slice(1)}
                title={label === name ? undefined : name[0].toUpperCase() + name.slice(1)}
                tabIndex={checked ? 0 : -1}
                className={`sop-diff-tab${checked ? " active" : ""}`}
                onClick={() => setTableCopyFormat(value)}
              >
                {label}
              </button>
            );
          })}
        </div>
      </div>
    </div>
  );
}
