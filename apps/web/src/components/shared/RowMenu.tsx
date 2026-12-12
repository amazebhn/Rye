import React from "react";
import { MoreHorizontal } from "lucide-react";
import CodeMenu from "../code/CodeMenu";

export interface RowMenuItem {
  label: string;
  icon: React.ReactNode;
  onSelect: () => void;
  danger?: boolean;
}

/**
 * The ⋯ on a row or card of a list page (SOPs, Agents, Skills, MCP servers, Bites): the app's menu (`CodeMenu`, so it
 * is portalled out of the list and never clipped by it) behind the faint `sop-menu-btn`. Clicks and keys in it stop at
 * the wrapper, so a card that opens on click or Enter doesn't open as well.
 */
export default function RowMenu({ label = "Options", items }: { label?: string; items: RowMenuItem[] }) {
  return (
    <span className="sop-menu-wrap" onClick={(e) => e.stopPropagation()} onKeyDown={(e) => e.stopPropagation()}>
      <CodeMenu label={label} title="Options" triggerClassName="icon-btn sop-menu-btn" menuClassName="row-menu" gap={3} trigger={<MoreHorizontal size={14} />}>
        {(close) => (
          <>
            {items.map((item) => (
              <button
                key={item.label}
                type="button"
                role="menuitem"
                className={`sidebar-dropdown-item${item.danger ? " code-menu-danger" : ""}`}
                onClick={() => { close(); item.onSelect(); }}
              >
                {item.icon}
                <span>{item.label}</span>
              </button>
            ))}
          </>
        )}
      </CodeMenu>
    </span>
  );
}
