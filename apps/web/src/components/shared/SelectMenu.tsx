import React, { useId, useLayoutEffect, useRef, useState } from "react";
import type { LucideIcon } from "lucide-react";
import { Check, ChevronDown, Search } from "lucide-react";
import CodeMenu from "../code/CodeMenu";
import {
  FIND_FROM,
  filterOptions,
  firstMatch,
  hasFindField,
  selectRows,
  triggerText,
  typeAheadIndex,
  type SelectOption,
} from "./selectOptions";

export type { SelectOption } from "./selectOptions";

/** How long typed letters count as one search in a short list (type-ahead), ms. */
const TYPE_AHEAD_MS = 600;

/**
 * A choice in a form (Settings' rows, the Bites editor) in the app's own menu instead of a native `<select>`, whose
 * popup is the operating system's. The trigger is ListFilter's 30px framed button (an optional icon, the current choice,
 * a chevron) at a fixed width the caller gives (`width`, or a class setting `--select-menu-width`), so a long choice
 * is cut short rather than moving the row. The menu is a CodeMenu (portalled, kept on screen) of radio rows: optional
 * group headings, a quiet detail at a row's end, a second line, disabled rows with their reason, a rule before a
 * "custom…" entry. A list longer than `findAt` (10) starts with a find field, focused on opening: typing narrows it,
 * Enter picks the first match, ↓ moves into the rows. A shorter list takes type-ahead (letters jump to a row). ↑/↓,
 * Home/End move; Escape closes onto the trigger; a pick puts focus back on the trigger.
 *
 * Name it by its row: `labelledBy` (the row's name element's id) makes the trigger read "Time zone, Europe/London";
 * `label` names the menu, and the trigger too when there is no `labelledBy`. `id` is the trigger's, for a
 * `<label htmlFor>`.
 */
export default function SelectMenu<T extends string>({
  value,
  options,
  onChange,
  label,
  labelledBy,
  id,
  icon: Icon,
  disabled = false,
  width,
  className = "",
  menuClassName = "",
  align = "right",
  findAt = FIND_FROM,
  findPlaceholder = "Find",
  placeholder,
}: {
  value: T;
  options: ReadonlyArray<SelectOption<T>>;
  onChange: (value: T) => void;
  /** What is being chosen ("Time zone"): the menu's name, and the trigger's without `labelledBy`. */
  label: string;
  labelledBy?: string;
  id?: string;
  icon?: LucideIcon;
  disabled?: boolean;
  /** The trigger's width, px. Without it a class (or the default 260px) decides. */
  width?: number;
  className?: string;
  menuClassName?: string;
  align?: "left" | "right";
  findAt?: number;
  findPlaceholder?: string;
  /** What the trigger shows when the value is none of the options and empty. */
  placeholder?: string;
}) {
  const ownId = useId();
  const triggerId = id ?? `select-${ownId}`;
  const valueId = `${triggerId}-value`;
  const current = value === "" && placeholder && !options.some((o) => o.value === value) ? placeholder : triggerText(options, value);
  const find = hasFindField(options.length, findAt);
  const style = width ? ({ "--select-menu-width": `${width}px` } as React.CSSProperties) : undefined;

  return (
    <div className={`select-menu ${className}`} style={style}>
      <CodeMenu
        label={labelledBy ? label : `${label}: ${current}`}
        labelledBy={labelledBy ? `${labelledBy} ${valueId}` : undefined}
        triggerId={triggerId}
        title={current}
        align={align}
        disabled={disabled}
        rootClassName="select-menu-root"
        triggerClassName="list-filter-btn select-menu-btn"
        menuClassName={`select-menu-pop${find ? " has-find" : ""} ${menuClassName}`}
        trigger={
          <>
            {Icon && <Icon size={13} className="list-filter-icon" aria-hidden="true" />}
            <span className="list-filter-value" id={valueId}>{current}</span>
            <ChevronDown size={13} className="list-filter-chevron" aria-hidden="true" />
          </>
        }
      >
        {(close) => (
          <SelectMenuBody
            value={value}
            options={options}
            find={find}
            findPlaceholder={findPlaceholder}
            onPick={(v) => {
              close();
              // Focus goes back to the trigger, as after a native select's choice (the row it was on is going away).
              document.getElementById(triggerId)?.focus({ preventScroll: true });
              if (v !== value) onChange(v);
            }}
          />
        )}
      </CodeMenu>
    </div>
  );
}

/** The open menu's contents: mounted on each opening, so the find field starts empty. */
function SelectMenuBody<T extends string>({
  value,
  options,
  find,
  findPlaceholder,
  onPick,
}: {
  value: T;
  options: ReadonlyArray<SelectOption<T>>;
  find: boolean;
  findPlaceholder: string;
  onPick: (value: T) => void;
}) {
  const [query, setQuery] = useState("");
  const listRef = useRef<HTMLDivElement>(null);
  const inputRef = useRef<HTMLInputElement>(null);
  const typed = useRef<{ text: string; at: number }>({ text: "", at: 0 });
  const kept = find ? filterOptions(options, query) : [...options];
  const rows = selectRows(query.trim() ? kept.map((o) => ({ ...o, separated: false })) : kept);

  // The chosen row is in view when the menu opens (a time zone far down the list).
  useLayoutEffect(() => {
    const list = listRef.current;
    const chosen = list?.querySelector<HTMLElement>("[aria-checked=true]");
    if (!list || !chosen) return;
    const top = chosen.offsetTop - list.offsetTop;
    if (top + chosen.offsetHeight > list.clientHeight) list.scrollTop = top - (list.clientHeight - chosen.offsetHeight) / 2;
  }, []);

  const items = () => Array.from(listRef.current?.querySelectorAll<HTMLButtonElement>("[role=menuitemradio]:not(:disabled)") ?? []);

  const onKeyDown = (e: React.KeyboardEvent) => {
    const target = e.target as HTMLElement;
    if (target === inputRef.current) {
      if (e.key === "Enter") {
        e.preventDefault();
        const first = firstMatch(kept);
        if (first) onPick(first.value);
      }
      return;
    }
    if (e.key === "Home" || e.key === "End") {
      const all = items();
      const to = e.key === "Home" ? all[0] : all[all.length - 1];
      if (to) {
        e.preventDefault();
        to.focus();
      }
      return;
    }
    // A letter on a row: into the find field (a long list), or type-ahead (a short one).
    if (e.key.length !== 1 || e.ctrlKey || e.metaKey || e.altKey || (e.key === " " && !typed.current.text)) return;
    e.preventDefault();
    if (find) {
      setQuery((q) => q + e.key);
      inputRef.current?.focus();
      return;
    }
    const now = Date.now();
    const text = now - typed.current.at > TYPE_AHEAD_MS ? e.key : typed.current.text + e.key;
    typed.current = { text, at: now };
    const all = items();
    const optionsShown = all.map((el) => ({ label: el.dataset.label ?? "" }));
    const at = typeAheadIndex(optionsShown, text, all.indexOf(target as HTMLButtonElement));
    if (at >= 0) all[at].focus();
  };

  // The chosen row takes focus on opening (CodeMenu reads `data-menu-focus`), else the first; the find field over both.
  const focusValue = options.some((o) => o.value === value && !o.disabled) ? value : null;

  return (
    <div className="select-menu-body" onKeyDown={onKeyDown}>
      {find && (
        <div className="select-menu-find">
          <Search size={14} aria-hidden="true" />
          <input
            ref={inputRef}
            data-menu-focus
            type="text"
            value={query}
            placeholder={findPlaceholder}
            aria-label={findPlaceholder}
            spellCheck={false}
            autoComplete="off"
            onChange={(e) => setQuery(e.target.value)}
          />
        </div>
      )}
      <div className="select-menu-list" ref={listRef}>
        {rows.map((row, i) => {
          if (row.kind === "separator") return <div key={`s${i}`} className="sidebar-dropdown-separator" role="separator" />;
          if (row.kind === "heading") return <p key={`h${i}`} className="code-menu-heading select-menu-heading" role="presentation">{row.label}</p>;
          const o = row.option;
          const checked = o.value === value;
          const second = o.disabled && o.reason ? o.reason : o.description;
          return (
            <button
              key={`o${o.value}`}
              type="button"
              role="menuitemradio"
              aria-checked={checked}
              disabled={o.disabled}
              data-label={o.label}
              data-menu-focus={!find && o.value === focusValue ? true : undefined}
              className={`sidebar-dropdown-item select-menu-item${second ? " has-second" : ""}`}
              title={o.reason ?? (o.label.length > 28 ? o.label : undefined)}
              onClick={() => onPick(o.value)}
            >
              <span className="select-menu-text">
                <span className="select-menu-label">{o.label}</span>
                {second && <span className="select-menu-second">{second}</span>}
              </span>
              {o.detail && <span className="select-menu-detail">{o.detail}</span>}
              <Check size={14} className={`select-menu-check${checked ? "" : " is-hidden"}`} aria-hidden="true" />
            </button>
          );
        })}
        {find && kept.length === 0 && <p className="select-menu-empty">No matches</p>}
      </div>
    </div>
  );
}
