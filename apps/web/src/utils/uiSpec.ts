// A ```ui block: one JSON object, {"tiles": [...]}, checked against the shared catalog (@rye/shared ui.ts).
// Forgiving like the chart parser: a tile that doesn't fit is dropped with a short reason, the rest are drawn, and
// only a block with nothing usable fails.

import { UI_LIMITS, UI_STATUSES, UI_TILE_TYPES, UI_TIMELINE_MIN_SPAN, type UiStatus, type UiTileType } from "@rye/shared";

export type Span = 1 | 2 | 3;

export interface UiTimelineEvent {
  when: string;
  label: string;
  detail?: string;
  /** Only when the agent gave one: it colours the event's dot. */
  tone?: UiStatus;
}

export type UiTile =
  | { type: "highlight"; span: Span; label: string; value: string; delta?: string; status: UiStatus; note?: string; bars?: number[] }
  | { type: "route"; span: Span; label?: string; from: { value: string; label?: string }; to: { value: string; label?: string }; status: UiStatus }
  | { type: "steps"; span: Span; title?: string; items: Array<{ text: string; done: boolean }> }
  | { type: "timeline"; span: Span; title?: string; events: UiTimelineEvent[] }
  | { type: "finding"; span: Span; title: string; text: string; source?: string }
  | { type: "callout"; span: Span; tone: UiStatus; lead?: string; text: string }
  | { type: "table"; span: Span; title?: string; columns: string[]; rows: string[][]; source?: string };

export interface UiBlockSpec {
  tiles: UiTile[];
  /** One short reason per tile that couldn't be drawn. */
  dropped: string[];
}

export type ParsedUi = { ok: true; spec: UiBlockSpec } | { ok: false; error: string; incomplete?: boolean };

const isRecord = (v: unknown): v is Record<string, unknown> => typeof v === "object" && v !== null && !Array.isArray(v);
const str = (v: unknown, max: number = UI_LIMITS.text): string | undefined => {
  if (typeof v === "number" && Number.isFinite(v)) return String(v);
  if (typeof v !== "string") return undefined;
  const t = v.trim();
  return t ? (t.length > max ? `${t.slice(0, max - 1)}…` : t) : undefined;
};
const status = (v: unknown, fallback: UiStatus): UiStatus => (UI_STATUSES as readonly string[]).includes(String(v)) ? (v as UiStatus) : fallback;
const span = (v: unknown): Span => (v === 2 || v === "2" ? 2 : v === 3 || v === "3" ? 3 : 1);
const resultId = (v: unknown): string | undefined => {
  const s = str(v, 80);
  return s && /^res_[A-Za-z0-9_-]+$/.test(s) ? s : undefined;
};

function tile(raw: unknown, index: number): UiTile | string {
  if (!isRecord(raw)) return `tile ${index + 1} isn't an object`;
  const type = String(raw.type ?? "") as UiTileType;
  if (!(UI_TILE_TYPES as readonly string[]).includes(type)) return `tile ${index + 1}: unknown type "${String(raw.type ?? "")}"`;
  const s = span(raw.span);
  switch (type) {
    case "highlight": {
      const label = str(raw.label, 80);
      const value = str(raw.value, 40);
      if (!label || !value) return `highlight ${index + 1} needs a label and a value`;
      const bars = Array.isArray(raw.bars)
        ? raw.bars.map(Number).filter((n) => Number.isFinite(n)).slice(-UI_LIMITS.bars)
        : undefined;
      return { type, span: s, label, value, delta: str(raw.delta, 40), status: status(raw.status, "neutral"), note: str(raw.note, 120), bars: bars && bars.length >= 2 ? bars : undefined };
    }
    case "route": {
      const end = (v: unknown) => (isRecord(v) ? { value: str(v.value, 40), label: str(v.label, 60) } : { value: str(v, 40), label: undefined });
      const from = end(raw.from);
      const to = end(raw.to);
      if (!from.value || !to.value) return `route ${index + 1} needs a "from" and a "to" value`;
      return { type, span: s, label: str(raw.label, 80), from: { value: from.value, label: from.label }, to: { value: to.value, label: to.label }, status: status(raw.status, "neutral") };
    }
    case "steps": {
      const items = (Array.isArray(raw.items) ? raw.items : [])
        .map((it) => (isRecord(it) ? { text: str(it.text, 200), done: it.done === true } : { text: str(it, 200), done: false }))
        .filter((it): it is { text: string; done: boolean } => Boolean(it.text))
        .slice(0, UI_LIMITS.steps);
      if (items.length === 0) return `steps ${index + 1} has no items`;
      return { type, span: s, title: str(raw.title, 80), items };
    }
    case "timeline": {
      // An event without a when or a label is left out, like an empty step; the rest are drawn in the agent's order.
      const events = (Array.isArray(raw.events) ? raw.events : [])
        .map((ev): UiTimelineEvent | null => {
          if (!isRecord(ev)) return null;
          const when = str(ev.when, 40);
          const label = str(ev.label, 200);
          if (!when || !label) return null;
          const tone = (UI_STATUSES as readonly string[]).includes(String(ev.tone)) ? (ev.tone as UiStatus) : undefined;
          return { when, label, detail: str(ev.detail, 240), tone };
        })
        .filter((ev): ev is UiTimelineEvent => ev !== null)
        .slice(0, UI_LIMITS.events);
      if (events.length === 0) return `timeline ${index + 1} has no events with a "when" and a "label"`;
      return { type, span: Math.max(s, UI_TIMELINE_MIN_SPAN) as Span, title: str(raw.title, 80), events };
    }
    case "finding": {
      const title = str(raw.title, 120);
      const text = str(raw.text);
      if (!title || !text) return `finding ${index + 1} needs a title and text`;
      return { type, span: s, title, text, source: resultId(raw.source) };
    }
    case "callout": {
      const text = str(raw.text);
      if (!text) return `callout ${index + 1} has no text`;
      return { type, span: s, tone: status(raw.tone, "warn"), lead: str(raw.lead, 120), text };
    }
    case "table": {
      const columns = (Array.isArray(raw.columns) ? raw.columns : []).map((c) => str(c, 40) ?? "").slice(0, UI_LIMITS.tableColumns);
      const rows = (Array.isArray(raw.rows) ? raw.rows : [])
        .filter(Array.isArray)
        .slice(0, UI_LIMITS.tableRows)
        .map((r) => columns.map((_, i) => str((r as unknown[])[i], 80) ?? ""));
      if (columns.length === 0 || rows.length === 0) return `table ${index + 1} needs columns and rows`;
      return { type, span: s, title: str(raw.title, 80), columns, rows, source: resultId(raw.source) };
    }
  }
}

export function parseUiSpec(source: string): ParsedUi {
  let raw: unknown;
  try {
    raw = JSON.parse(source);
  } catch {
    // While a reply streams the block is unfinished: say so quietly instead of showing an error.
    return { ok: false, error: "The ui block is not valid JSON.", incomplete: !source.trim().endsWith("}") };
  }
  const list = Array.isArray(raw) ? raw : isRecord(raw) && Array.isArray(raw.tiles) ? raw.tiles : null;
  if (!list) return { ok: false, error: 'The ui block needs {"tiles": [...]}.' };
  const tiles: UiTile[] = [];
  const dropped: string[] = [];
  list.slice(0, UI_LIMITS.tiles).forEach((t, i) => {
    const parsed = tile(t, i);
    if (typeof parsed === "string") dropped.push(parsed);
    else tiles.push(parsed);
  });
  if (list.length > UI_LIMITS.tiles) dropped.push(`${list.length - UI_LIMITS.tiles} tiles past the first ${UI_LIMITS.tiles}`);
  if (tiles.length === 0) return { ok: false, error: dropped[0] ?? "The ui block has no tiles." };
  return { ok: true, spec: { tiles, dropped } };
}

/**
 * The columns each tile covers in a grid `cols` wide, with every row filled: a tile that doesn't fit what is left of
 * its row starts the next one, and the tile before it stretches over the gap; the last tile fills the last row.
 * Order is kept (the agent's order is the reading order). `wide` tiles take a whole row. (A timeline's span is at
 * least 2 already, from the parser.)
 */
export function fillRows(spans: number[], cols: number, wide: boolean[] = []): number[] {
  const out = spans.map((s, i) => (wide[i] ? cols : Math.max(1, Math.min(s, cols))));
  let used = 0;
  for (let i = 0; i < out.length; i++) {
    if (used > 0 && used + out[i] > cols) {
      out[i - 1] += cols - used;
      used = 0;
    }
    used = (used + out[i]) % cols;
  }
  if (used > 0 && out.length > 0) out[out.length - 1] += cols - used;
  return out;
}

/** Tiles that take the whole row of a two-column (narrow) block: they need the width. */
export const wideOnTwoColumns = (t: UiTile): boolean =>
  t.type === "steps" || t.type === "table" || t.type === "route" || t.type === "timeline";

/** A tile as plain text: what "Ask about this" quotes. */
export function tileText(t: UiTile): string {
  switch (t.type) {
    case "highlight":
      return [`${t.label}: ${t.value}`, t.delta, t.note].filter(Boolean).join(" · ");
    case "route":
      return `${t.label ? `${t.label}: ` : ""}${t.from.value}${t.from.label ? ` (${t.from.label})` : ""} → ${t.to.value}${t.to.label ? ` (${t.to.label})` : ""}`;
    case "steps":
      return [t.title, ...t.items.map((it) => `${it.done ? "✓" : "○"} ${it.text}`)].filter(Boolean).join("\n");
    case "timeline":
      return [t.title, ...t.events.map((ev) => `${ev.when} · ${ev.label}${ev.detail ? `: ${ev.detail}` : ""}`)].filter(Boolean).join("\n");
    case "finding":
      return `${t.title}. ${t.text}${t.source ? ` (${t.source})` : ""}`;
    case "callout":
      return [t.lead, t.text].filter(Boolean).join(" ");
    case "table":
      return [t.title, t.columns.join(" | "), ...t.rows.map((r) => r.join(" | "))].filter(Boolean).join("\n");
  }
}
