/**
 * Notes and other chats named inside a message. The composer draws them as pills (like an agent's @tag and a task's
 * "T-12"), and they are sent as text the model can read and the server can find:
 *
 *   [[note:Projects/Launch plan.md|Launch plan]]
 *   [[chat:3f2a…|Billing export bug]]
 *
 * Rye's own `[[kind:id|label]]` form (agent instructions pin `[[sop:id|title]]` the same way). The id part is the
 * note's vault path or the chat's id; the label is what the pill shows and what the model reads. Neither can hold
 * "|" or "]]" (or a line break): `linkLabel` makes a label safe, a path with them can't be linked.
 */

export type ContextLinkKind = "note" | "chat";

export interface ContextLink {
  kind: ContextLinkKind;
  /** The note's vault path, or the chat's id. */
  target: string;
  label: string;
  /** Where it sits in the text: `[[` to `]]` inclusive of both. */
  start: number;
  end: number;
}

const LINK_RE = /\[\[(note|chat):([^\]|\n]{1,1024})\|([^\]\n]{0,200})\]\]/g;

/** A label as a link can hold it: one line, no "|" or "]", at most 120 characters. */
export function linkLabel(text: string): string {
  const clean = text.replace(/[|\]\n\r]+/g, " ").replace(/\[\[/g, "[").replace(/\s+/g, " ").trim();
  return clean.length > 120 ? `${clean.slice(0, 119)}…` : clean;
}

/** `[[note:path|label]]` or `[[chat:id|label]]`; null when the target can't be written into one. */
export function formatContextLink(kind: ContextLinkKind, target: string, label: string): string | null {
  if (!target || /[|\]\n]/.test(target) || target.length > 1024) return null;
  return `[[${kind}:${target}|${linkLabel(label) || target}]]`;
}

/** Every note and chat link in the text, in order. */
export function findContextLinks(text: string): ContextLink[] {
  const out: ContextLink[] = [];
  for (const m of text.matchAll(LINK_RE)) {
    out.push({ kind: m[1] as ContextLinkKind, target: m[2], label: m[3].trim() || m[2], start: m.index!, end: m.index! + m[0].length });
  }
  return out;
}

/** The text with each link replaced by its label: how a message reads without the pills (titles, previews). */
export function plainContextLinks(text: string): string {
  return text.replace(LINK_RE, (_all, _kind, target: string, label: string) => label.trim() || target);
}
