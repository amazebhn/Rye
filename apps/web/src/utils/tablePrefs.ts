/**
 * How tables are drawn and copied, set in Settings → General and kept in this browser.
 * Every table viewer reads it through the hook, so a change applies everywhere
 * at once (and in other tabs, through the storage event).
 */

import { useEffect, useState } from "react";
import { DEFAULT_TABLE_COPY_FORMAT, isTableCopyFormat, type TableCopyFormat } from "./tableCopy";

const STRIPES_KEY = "rye-table-stripes";
const COPY_KEY = "rye-table-copy";
const CHANGED = "rye-table-prefs-changed";

export function readStripedRows(): boolean {
  try {
    return localStorage.getItem(STRIPES_KEY) !== "off";
  } catch {
    return true;
  }
}

export function setStripedRows(on: boolean): void {
  try {
    if (on) localStorage.removeItem(STRIPES_KEY);
    else localStorage.setItem(STRIPES_KEY, "off");
  } catch {
    // Private mode: the change lasts for this page only.
  }
  window.dispatchEvent(new CustomEvent(CHANGED, { detail: STRIPES_KEY }));
}

/** Whether table rows are striped; updates when it is changed here or in another tab. */
export function useStripedRows(): boolean {
  return usePref(STRIPES_KEY, readStripedRows);
}

/**
 * How a table is copied ("Copy tables as": tab-separated, CSV, Markdown or JSON; utils/tableCopy.ts). Read when a
 * copy button is pressed, so it never needs a re-render to apply; `useTableCopyFormat` is for the buttons' labels.
 * Tab-separated when nothing is stored: before the setting, a reply's table copied as Markdown and a stored result
 * as CSV, and tab-separated is what a spreadsheet pastes into cells.
 */
export function readTableCopyFormat(): TableCopyFormat {
  try {
    const stored = localStorage.getItem(COPY_KEY);
    return isTableCopyFormat(stored) ? stored : DEFAULT_TABLE_COPY_FORMAT;
  } catch {
    return DEFAULT_TABLE_COPY_FORMAT;
  }
}

export function setTableCopyFormat(format: TableCopyFormat): void {
  try {
    if (format === DEFAULT_TABLE_COPY_FORMAT) localStorage.removeItem(COPY_KEY);
    else localStorage.setItem(COPY_KEY, format);
  } catch {
    // Private mode: the change lasts for this page only.
  }
  window.dispatchEvent(new CustomEvent(CHANGED, { detail: COPY_KEY }));
}

export function useTableCopyFormat(): TableCopyFormat {
  return usePref(COPY_KEY, readTableCopyFormat);
}

/** A preference that follows changes made here (the CHANGED event names its key) or in another tab. */
function usePref<T>(key: string, read: () => T): T {
  const [value, setValue] = useState(read);
  useEffect(() => {
    const here = (e: Event) => {
      if ((e as CustomEvent<string>).detail === key) setValue(read());
    };
    const elsewhere = (e: StorageEvent) => {
      if (e.key === key || e.key === null) setValue(read());
    };
    window.addEventListener(CHANGED, here);
    window.addEventListener("storage", elsewhere);
    return () => {
      window.removeEventListener(CHANGED, here);
      window.removeEventListener("storage", elsewhere);
    };
  }, [key, read]);
  return value;
}
