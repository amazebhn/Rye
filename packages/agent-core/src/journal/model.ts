/**
 * The journal's two model calls, both on the "Titles & step labels" task model (docs/design/journal.md §3.2): one
 * line for a chat that went quiet, and a summary of a block of lines. Never on a run's path: the service makes them
 * in the background, one at a time. Tests pass their own `JournalModel` and never reach this.
 */

import type { AssistantMessage } from "@earendil-works/pi-ai";
import { getSettings } from "../config.js";
import { apiKeyFor, models, resolveModel } from "../llm-provider.js";
import { resolveTaskModelId } from "../model-tiers.js";

/** Longest line kept, in characters (the date is added by Rye, outside it). */
export const LINE_CHARS = 160;
/** Longest summary kept. */
export const SUMMARY_CHARS = 320;

export interface JournalModel {
  /** One line for a chat, from its title and its latest messages; null when the model gives none. */
  line(input: { title: string; transcript: string; signal?: AbortSignal }): Promise<string | null>;
  /** One paragraph covering `lines` (already dated), oldest first; null when the model gives none. */
  summary(input: { lines: string[]; signal?: AbortSignal }): Promise<string | null>;
}

const LINE_SYSTEM =
  "You keep a journal of an assistant's conversations with a user. For the conversation given, write ONE line of at most " +
  `${LINE_CHARS - 20} characters: what it was about, then what was found or decided, stated as settled (found…, decided…), ` +
  "never as something to check, verify or look into. Keep names, identifiers and numbers that matter. Only if something was " +
  'explicitly left unresolved, end with "left open: …". No date, no quotes, no "The user asked". ' +
  "Example: Replica lag on orders-db: found the nightly vacuum on order_events; decided to move it to 3am. Output only the line.";

const SUMMARY_SYSTEM =
  "You compress an assistant's journal. Given journal lines (one per conversation, oldest first), write ONE paragraph of at most " +
  `${SUMMARY_CHARS - 20} characters covering the main topics and what was found or decided, most important first. Keep identifiers ` +
  "(systems, tables, tickets) that recur. Output only the paragraph.";

async function complete(systemPrompt: string, prompt: string, signal?: AbortSignal): Promise<string | null> {
  const settings = getSettings();
  const model = await resolveModel(settings, await resolveTaskModelId(settings, "labels"));
  const apiKey = await apiKeyFor(model);
  const result = (await models.complete(
    model,
    { systemPrompt, messages: [{ role: "user", content: prompt, timestamp: Date.now() }] },
    { apiKey, temperature: 0, maxTokens: 400, ...(signal ? { signal } : {}) },
  )) as AssistantMessage;
  if (result.stopReason === "error" || result.stopReason === "aborted") throw new Error(result.errorMessage ?? `model call ${result.stopReason}`);
  return result.content.map((b) => (b.type === "text" ? b.text : "")).join("").trim() || null;
}

export const labelsJournalModel: JournalModel = {
  line: ({ title, transcript, signal }) => complete(LINE_SYSTEM, `Title: ${title}\n\nThe conversation (its latest part):\n${transcript}`, signal),
  summary: ({ lines, signal }) => complete(SUMMARY_SYSTEM, `Journal lines:\n${lines.map((l) => `- ${l}`).join("\n")}`, signal),
};

/**
 * A model's answer as one clean line: the first non-empty line, without bullets, quotes or a "Line:" label, cut at a
 * word. `cut` shortens it (PII mode passes `cutOutsideTokens`, so masked text is never cut inside a token).
 */
export function cleanLine(text: string, max: number, cut: (s: string, max: number) => string = (s, n) => s.slice(0, n)): string {
  const first = text.split("\n").map((l) => l.trim()).find(Boolean) ?? "";
  const bare = first
    .replace(/^(?:[-*•]\s+|\d+[.)]\s+)/, "")
    .replace(/^(?:line|summary|journal)\s*:\s*/i, "")
    .replace(/^["'“”]+|["'“”]+$/g, "")
    .replace(/\s+/g, " ")
    .trim();
  if (bare.length <= max) return bare;
  const head = cut(bare, max - 1);
  const space = head.lastIndexOf(" ");
  return `${(space > max * 0.6 ? head.slice(0, space) : head).replace(/[\s,;:.-]+$/, "")}…`;
}

/** A summary as one paragraph (its lines joined), cut at a word. */
export function cleanSummary(text: string, max: number, cut?: (s: string, max: number) => string): string {
  return cleanLine(text.replace(/\n+/g, " "), max, cut);
}
