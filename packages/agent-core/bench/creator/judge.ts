/**
 * The rubric judge: one model call per scored reply, deciding each rubric item yes or no with a quote from the reply.
 *
 * Strict by construction: the answer must be JSON, an item counts only with verdict "yes" AND a quote that really is in
 * the reply (`quoteFound`), and an item the judge skipped counts as a fail. The judge sees the task and the reply, never
 * the agent's instructions or which creator prompt made it; the agent under test never sees the rubric.
 *
 * It runs as a low-context custom agent (skip_base_prompt, no tools) on a utility Rye server, so it uses the same
 * providers as everything else; temperature can't be set through Rye, so it is the provider's default (noted in the
 * report). Pure parts are tested in tests/bench-creator.test.ts.
 */

import type { RubricItem } from "./roles.js";
import type { ItemResult } from "./score.js";

export const JUDGE_INSTRUCTIONS = [
  "You are a strict evaluator. You are given a task that was sent to an assistant, the assistant's reply, and a rubric of yes/no items.",
  "For each rubric item decide whether the reply clearly satisfies it.",
  "Answer \"yes\" only when you can copy, word for word, a short passage from the reply (one sentence or less) that shows it. If you can't, answer \"no\".",
  "Judge only what the reply says, not what it might have meant. Don't give credit for things the task stated but the reply didn't address.",
  "Respond with JSON only, no other text and no code fence, exactly in this shape:",
  '{"items": [{"id": "<rubric id>", "verdict": "yes" | "no", "quote": "<exact words copied from the reply, or empty>", "reason": "<one short sentence>"}]}',
].join("\n");

const REPLY_CHARS = 14_000;

/** The message for one judging call. */
export function judgeMessage(task: string, reply: string, rubric: RubricItem[], clarification?: string): string {
  const shown = reply.length > REPLY_CHARS ? `${reply.slice(0, REPLY_CHARS)}\n[… reply cut at ${REPLY_CHARS} characters]` : reply;
  return [
    "TASK SENT TO THE ASSISTANT:",
    "<<<",
    task,
    ">>>",
    ...(clarification ? ["", "FOLLOW-UP THE USER SENT AFTER THE ASSISTANT ASKED A QUESTION:", "<<<", clarification, ">>>"] : []),
    "",
    "THE ASSISTANT'S REPLY:",
    "<<<",
    shown,
    ">>>",
    "",
    "RUBRIC:",
    ...rubric.map((r) => `- ${r.id}: ${r.text}`),
    "",
    "Return the JSON now, with one entry for every rubric id.",
  ].join("\n");
}

const norm = (s: string) =>
  s
    .toLowerCase()
    .replace(/[*_`#>|]/g, " ")
    .replace(/[“”]/g, '"')
    .replace(/[‘’]/g, "'")
    .replace(/[–—]/g, "-")
    .replace(/\s+/g, " ")
    .trim();

/**
 * Whether a quote is really in the reply: the whole quote (case, whitespace and Markdown marks aside), or for a longer
 * quote runs of 8 consecutive words that together cover at least 80% of it, since judges often drop a word or an
 * ellipsis when copying (but a quote with a made-up clause on the end doesn't pass).
 */
export function quoteFound(reply: string, quote: string): boolean {
  const q = norm(quote).replace(/^["']|["']$/g, "").replace(/\.\.\.|…/g, " ").trim();
  if (q.length < 4) return false;
  const r = norm(reply);
  if (r.includes(q)) return true;
  const words = q.split(" ").filter(Boolean);
  if (words.length < 8) return false;
  const covered = new Set<number>();
  for (let i = 0; i + 8 <= words.length; i++) if (r.includes(words.slice(i, i + 8).join(" "))) for (let j = i; j < i + 8; j++) covered.add(j);
  return covered.size / words.length >= 0.8;
}

/** The first JSON object in a model's answer (a code fence and any thinking before it dropped). */
export function extractJson(text: string): unknown {
  const cleaned = text.replace(/<think(ing)?>[\s\S]*?<\/think(ing)?>/gi, "").replace(/```(?:json)?/gi, "");
  const start = cleaned.indexOf("{");
  const end = cleaned.lastIndexOf("}");
  if (start < 0 || end <= start) return null;
  try {
    return JSON.parse(cleaned.slice(start, end + 1));
  } catch {
    return null;
  }
}

/** The rubric's items as scored by a judge answer; anything missing, unparsable or unquoted is a fail with the reason. */
export function parseJudgement(answer: string, rubric: RubricItem[], reply: string): ItemResult[] {
  const parsed = extractJson(answer) as { items?: unknown } | null;
  const entries = Array.isArray(parsed?.items) ? (parsed!.items as Array<Record<string, unknown>>) : [];
  return rubric.map((r) => {
    const base = { id: r.id, kind: "judge" as const, text: r.text };
    if (!parsed) return { ...base, score: 0, note: "judge answer wasn't JSON" };
    const e = entries.find((x) => String(x?.id ?? "").trim() === r.id);
    if (!e) return { ...base, score: 0, note: "judge gave no verdict" };
    const verdict = String(e.verdict ?? "").trim().toLowerCase();
    const quote = typeof e.quote === "string" ? e.quote.trim() : "";
    const reason = typeof e.reason === "string" ? e.reason.trim() : "";
    if (verdict !== "yes") return { ...base, score: 0, note: `no: ${reason}`.trim() };
    if (!quote) return { ...base, score: 0, note: `yes without a quote (counted as fail): ${reason}` };
    if (!quoteFound(reply, quote)) return { ...base, score: 0, note: `yes, but the quote isn't in the reply (counted as fail): "${quote.slice(0, 120)}"` };
    return { ...base, score: 1, note: `"${quote.slice(0, 160)}"` };
  });
}
