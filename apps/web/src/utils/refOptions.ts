import { useEffect, useState } from "react";
import type { ContextRef } from "./attachments";
import { useSyncRefresh } from "./sync";

/**
 * SOPs and tools a message can be pointed at, as the + menu's pickers and the composer's "/sop" and "/tool" list
 * them, and the few picked last in this browser (shown first in both).
 */

export type RefKind = "sop" | "tool" | "task";

export interface RefOption {
  /** An SOP, a tool or a task (quotes come from text selections, not from these lists). */
  ref: Exclude<ContextRef, { type: "quote" } | { type: "board_card" }>;
  label: string;
  /** A tool's code name (searchable, not shown), or a task's number, shown faint before its title. */
  sub?: string;
  detail: string;
  section?: string;
}

interface SopRow { id: number; title: string; description?: string }
interface ToolGroupRow { id: string; title?: string; description: string; tools: Array<{ name: string; title?: string; description: string }> }

export const REF_FAILED: Record<RefKind, string> = {
  sop: "Couldn't load SOPs.",
  tool: "Couldn't load tools.",
  task: "Couldn't load tasks.",
};

/** The SOPs or the tools, fetched when `kind` is set (null: nothing is asked for). Tasks come from `useTasksWhen`. */
export function useRefOptions(kind: "sop" | "tool" | null): { options: RefOption[] | null; error: string | null } {
  const [state, setState] = useState<{ kind: string | null; options: RefOption[] | null; error: string | null }>({ kind: null, options: null, error: null });
  // While the tool list is open, an MCP server connecting or going away changes what is in it.
  const [mcpVersion, setMcpVersion] = useState(0);
  useSyncRefresh("mcp", () => { if (kind === "tool") setMcpVersion((n) => n + 1); });
  useEffect(() => {
    if (!kind) return;
    let live = true;
    setState((s) => (s.kind === kind ? s : { kind, options: null, error: null }));
    const load = kind === "sop"
      ? fetch("/sop/").then((r) => r.json()).then((rows: SopRow[]) =>
          rows.map((s): RefOption => ({ ref: { type: "sop", id: s.id, title: s.title }, label: s.title, detail: s.description ?? "" })),
        )
      : fetch("/chat/tools").then((r) => r.json()).then((data: { groups: ToolGroupRow[] }) =>
          data.groups.flatMap((g) =>
            g.tools.map((t): RefOption => ({
              ref: { type: "tool", name: t.name, group: g.id },
              label: t.title ?? t.name,
              ...(t.title ? { sub: t.name } : {}),
              detail: t.description,
              section: g.title ?? g.id,
            })),
          ),
        );
    load
      .then((options) => { if (live) setState({ kind, options, error: null }); })
      .catch(() => { if (live) setState({ kind, options: null, error: REF_FAILED[kind] }); });
    return () => { live = false; };
  }, [kind, mcpVersion]);
  return state.kind === kind ? { options: state.options, error: state.error } : { options: null, error: null };
}

/** The last few SOPs, tools or tasks picked, newest first, kept in this browser. */
const RECENT_LIMIT = 4;
const recentKey = (kind: RefKind) => `rye-recent-${kind}s`;

export function readRecentRefs(kind: RefKind): string[] {
  try {
    const parsed = JSON.parse(window.localStorage.getItem(recentKey(kind)) ?? "[]") as unknown;
    return Array.isArray(parsed) ? parsed.filter((k): k is string => typeof k === "string").slice(0, RECENT_LIMIT) : [];
  } catch {
    return [];
  }
}

export function recordRecentRef(kind: RefKind, key: string): void {
  try {
    const next = [key, ...readRecentRefs(kind).filter((k) => k !== key)].slice(0, RECENT_LIMIT);
    window.localStorage.setItem(recentKey(kind), JSON.stringify(next));
  } catch {
    // Private mode or storage full: recents just aren't remembered.
  }
}

/** Options whose words contain the query (any case), or, for no query, the recent ones first. */
export function filterRefOptions(options: RefOption[], query: string, recent: string[], keyOf: (ref: RefOption["ref"]) => string): RefOption[] {
  const q = query.trim().toLowerCase();
  if (q) return options.filter((o) => `${o.label} ${o.sub ?? ""} ${o.detail} ${o.section ?? ""}`.toLowerCase().includes(q));
  const byKey = new Map(options.map((o) => [keyOf(o.ref), o]));
  const first = recent.flatMap((key) => byKey.get(key) ?? []);
  return [...first, ...options.filter((o) => !first.includes(o))];
}
