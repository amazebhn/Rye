import type { LucideIcon } from "lucide-react";
import { Check, ChevronDown } from "lucide-react";
import CodeMenu from "../code/CodeMenu";

/**
 * A compact choice in a list page's toolbar (Memory's entry type, Tools' environment): a 30px button like the
 * toolbar's other controls (icon, the current choice, a chevron) opening the app's own menu (`.sidebar-dropdown`,
 * the same rows and check mark as every other menu), not the operating system's popup that a native <select>
 * gave. Arrow keys move, Escape closes.
 */
export default function ListFilter<T extends string>({
  label,
  icon: Icon,
  value,
  options,
  onChange,
  className = "",
  title,
}: {
  /** What is being chosen ("Entry type"), for screen readers and the menu's heading. */
  label: string;
  icon: LucideIcon;
  value: T;
  options: ReadonlyArray<{ value: T; label: string }>;
  onChange: (value: T) => void;
  className?: string;
  title?: string;
}) {
  const current = options.find((o) => o.value === value)?.label ?? value;
  return (
    <div className={`list-filter ${className}`}>
      <CodeMenu
        label={`${label}: ${current}`}
        title={title ?? label}
        align="right"
        triggerClassName="list-filter-btn"
        menuClassName="list-filter-menu"
        trigger={
          <>
            <Icon size={13} className="list-filter-icon" aria-hidden="true" />
            <span className="list-filter-value">{current}</span>
            <ChevronDown size={13} className="list-filter-chevron" aria-hidden="true" />
          </>
        }
      >
        {(close) => (
          <>
            <p className="code-menu-heading">{label}</p>
            {options.map((o) => (
              <button
                key={o.value}
                type="button"
                role="menuitemradio"
                aria-checked={o.value === value}
                className="sidebar-dropdown-item code-menu-check"
                onClick={() => {
                  close();
                  onChange(o.value);
                }}
              >
                <span>{o.label}</span>
                {o.value === value && <Check size={15} aria-hidden="true" />}
              </button>
            ))}
          </>
        )}
      </CodeMenu>
    </div>
  );
}
