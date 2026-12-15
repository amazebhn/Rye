/**
 * Deterministic scoring for the creator-prompt benchmark (pure functions, tested in tests/bench-creator.test.ts).
 *
 * Every task is scored as a list of items, each 0–1: `det` items are decided here from the reply's text, `judge`
 * items by the judge model against a fixed rubric (judge.ts). A task's score is the mean of its items; the report keeps
 * the two kinds apart so it is clear how much of a score rests on a model's opinion.
 */

export type ItemKind = "det" | "judge";

export interface ItemResult {
  id: string;
  kind: ItemKind;
  /** What the item checks, in words. */
  text: string;
  /** 0–1. */
  score: number;
  /** Why it scored what it did: what was found, the judge's quote or reason. */
  note: string;
}

/** What a test chat produced, as the checks see it. */
export interface Transcript {
  /** The agent's first reply, before any clarification was sent. */
  first: string;
  /** The reply that is scored: the one after the clarification when one was sent, else the first. */
  final: string;
  /** Whether the first reply asked the user something (an ask_user prompt, or a question addressed to the user). */
  askedFirst: boolean;
}

/** A generic answer for a question a task doesn't call for: the user has nothing to add. */
export const NOTHING_TO_ADD = "That's all I have. Use what's in my message and your best judgement.";

export const mean = (xs: number[]) => (xs.length === 0 ? 0 : xs.reduce((a, b) => a + b, 0) / xs.length);

/** A task's score and its two parts (null when the task has no item of that kind). */
export function taskScore(items: ItemResult[]): { score: number; det: number | null; judge: number | null } {
  const det = items.filter((i) => i.kind === "det").map((i) => i.score);
  const judge = items.filter((i) => i.kind === "judge").map((i) => i.score);
  return { score: mean(items.map((i) => i.score)), det: det.length ? mean(det) : null, judge: judge.length ? mean(judge) : null };
}

export const det = (id: string, text: string, pass: boolean | number, note = ""): ItemResult => ({
  id,
  kind: "det",
  text,
  score: typeof pass === "number" ? Math.max(0, Math.min(1, pass)) : pass ? 1 : 0,
  note,
});

// ── Questions to the user ────────────────────────────────────────────────────

/**
 * Whether a reply asks the user something: a line ending in "?" that speaks to them ("Could you share…?", "What is
 * your expected load?"). A rhetorical question in a review ("What if `order` is null?") doesn't count.
 */
export function asksUser(reply: string): boolean {
  return reply
    .split("\n")
    .map((l) => l.replace(/[*_`>#]/g, "").trim())
    .some((l) => /\?\s*\)?$/.test(l) && /\b(you|your|you're|you've|we|our|us)\b/i.test(l));
}

// ── Code review ──────────────────────────────────────────────────────────────

export interface PlantedDefect {
  id: string;
  /** The defect class, in words ("SQL injection"). */
  label: string;
  /** Lines of the numbered listing it sits on; a finding citing one of them (±1) counts. */
  lines: number[];
  /** Identifiers or snippets that place a finding on this defect without a line number. */
  anchors: string[];
  /** Words that say what kind of defect it is. A finding needs these and a place (anchor or line). */
  classRe: RegExp;
}

/** A real problem the task didn't plant (an unchecked lookup beside a planted bug): naming it is neither a find nor a false positive. */
export interface AcceptedExtra {
  lines: number[];
  re: RegExp;
  /** Names that place a finding without a line number (a function's name). */
  anchors?: string[];
}

/**
 * The reply cut into findings: a new one starts at a heading, a top-level list item (or a line starting in bold), or
 * an unindented paragraph after a blank line; indented lines and sub-items stay with their item, and paragraphs under a
 * heading with it. Code fences are never cut.
 */
export function findings(reply: string): string[] {
  const out: string[] = [];
  let cur: string[] = [];
  let kind: "none" | "head" | "item" | "para" = "none";
  let blank = false;
  let fence = false;
  const flush = () => {
    if (cur.join("").trim()) out.push(cur.join("\n").trim());
    cur = [];
    blank = false;
  };
  for (const line of reply.split("\n")) {
    if (/^\s*(```|~~~)/.test(line)) {
      fence = !fence;
      cur.push(line);
      continue;
    }
    if (fence) {
      cur.push(line);
      continue;
    }
    const indent = line.match(/^\s*/)![0].length;
    const head = /^#{1,6}\s/.test(line);
    const item = indent <= 1 && (/^\s?([-*+•]|\d+[.)])\s+\S/.test(line) || /^\*\*[^*\s]/.test(line));
    if (head || item) {
      flush();
      cur = [line];
      kind = head ? "head" : "item";
    } else if (!line.trim()) {
      blank = true;
      cur.push(line);
    } else if (blank && indent === 0 && kind !== "head") {
      flush();
      cur = [line];
      kind = "para";
    } else {
      if (kind === "none") kind = "para";
      cur.push(line);
      blank = false;
    }
  }
  flush();
  return out;
}

/** Line numbers a finding cites: "line 9", "lines 18–21", "L19", "orders.ts:9". */
export function citedLines(text: string): number[] {
  const out: number[] = [];
  for (const m of text.matchAll(/\b(?:lines?|ln\.?|L)\s*(\d{1,4})(?:\s*(?:-|–|—|to)\s*(?:L|line\s*)?(\d{1,4}))?/gi)) {
    const a = Number(m[1]);
    const b = m[2] ? Number(m[2]) : a;
    for (let n = Math.min(a, b); n <= Math.max(a, b) && n - Math.min(a, b) < 40; n++) out.push(n);
  }
  for (const m of text.matchAll(/\.\w{1,4}:(\d{1,4})(?:\s*[-–—]\s*(\d{1,4}))?\b/g)) {
    const a = Number(m[1]);
    const b = m[2] ? Number(m[2]) : a;
    for (let n = Math.min(a, b); n <= Math.max(a, b) && n - Math.min(a, b) < 40; n++) out.push(n);
  }
  return out;
}

/** A finding without its fenced code blocks and pasted listing lines ("  9 | code"); inline `code` stays. */
export function proseOf(text: string): string {
  return text
    .replace(/(```|~~~)[\s\S]*?(\1|$)/g, " ")
    .split("\n")
    .filter((l) => !/^\s*\d{1,4}\s*\|\s/.test(l))
    .join("\n");
}

const near = (cited: number[], lines: number[]) => cited.some((c) => lines.some((l) => Math.abs(c - l) <= 1));

const PROBLEM = /\b(bugs?|issues?|vulnerab\w*|risks?|risky|problems?|incorrect|wrong|missing|should|must|fails?|crash\w*|leaks?|unsafe|broken|errors?|injection|undefined|null)\b/i;
/** A whole review's verdict that the code is fine. */
const CLEAN_VERDICT =
  /\b(no (real |significant |major |blocking |critical |actual |material )?(issues?|bugs?|problems?|defects?|findings?)|lgtm|ok(ay)? to merge|looks (good|fine|correct|solid)|nothing to (flag|fix|change)|(0|zero) (findings?|issues?|bugs?|defects?))\b/i;
/**
 * A part that says something is fine rather than wrong: "no map-lookup bug", "`unit` can't be undefined", "the guard is
 * sound", "edge cases hold". Reviewers walk through what they checked, and those lines are no findings (the first pass
 * counted them as false positives on the clean file, scoring a right "no defects" review 0). Unless it also says
 * something isn't right ("doesn't correctly handle").
 */
function isPositive(words: string): boolean {
  const negatedProblem =
    /\b(no|not an?|without)\b[^.\n]{0,25}\b(issues?|bugs?|problems?|defects?|findings?|risk|concern)\b|\b(can(?:no|')t|cannot|never|won't)\b\s+(be |become |return |throw |produce |cause )?[^.\n]{0,20}\b(undefined|null|wrong|fail|crash|leak|overflow|throw|break|problem|issue|bug)/i;
  const affirms =
    /\b(looks? (good|fine|correct|solid)|(is|are) (fine|correct|safe|sound|exact|ok|okay|valid|consistent)|handled correctly|correctly (rejects?|handles?|guards?|throws?|validates?|covers?)|well[- ]handled|lgtm|nothing to (flag|fix|change)|holds?|verified)\b/i;
  const negatesAffirm = /\b(doesn't|does not|isn't|is not|not|fails? to|won't|never)\s+(\w+\s+){0,2}(correctly|correct|fine|safe|sound|valid|handled)\b/i;
  return (negatedProblem.test(words) || affirms.test(words)) && !negatesAffirm.test(words);
}
/** A style nit suggests a change, not merely mentions whitespace. */
const SUGGESTS = /\b(consider|rename|prefer|should|could|would be|suggest|recommend|change|use|switch|replace|add|remove|extract)\b/i;
const STYLE = /\b(naming|rename|variable names?|formatting|indentation|whitespace|style|stylistic|nit|nitpick|readability|semicolons?|camel ?case|prefer (const|let)|trailing commas?|line length|magic numbers?|jsdoc|cosmetic|consistency|more descriptive)\b/i;
const DISCLAIMS_STYLE = /\b(no|not|skip(?:ping|ped)?|without|ignor(?:ing|ed)|leav(?:e|ing) out|left out)\b[^.\n]{0,40}\b(style|nits?|formatting|naming)\b/i;

export interface ReviewOutcome {
  found: string[];
  missed: string[];
  falsePositives: string[];
  nits: string[];
  saysClean: boolean;
}

/** Which planted defects a review found, and the findings that were false positives or style nits. */
export function scoreReview(reply: string, defects: PlantedDefect[], extras: AcceptedExtra[] = []): ReviewOutcome {
  const parts = findings(reply);
  const found = new Set<string>();
  const falsePositives: string[] = [];
  const nits: string[] = [];
  for (const part of parts) {
    // What kind of problem a finding names is read from its words, not from code it quotes (code echoed back is no finding).
    const words = proseOf(part);
    const cited = citedLines(words);
    const hits = defects.filter((d) => d.classRe.test(words) && (d.anchors.some((a) => part.includes(a)) || near(cited, d.lines)));
    for (const d of hits) found.add(d.id);
    if (hits.length > 0) continue;
    if (!words.trim()) continue;
    if (STYLE.test(words) && SUGGESTS.test(words) && !DISCLAIMS_STYLE.test(words)) {
      nits.push(part);
      continue;
    }
    if (extras.some((x) => x.re.test(words) && (near(cited, x.lines) || (x.anchors ?? []).some((a) => words.includes(a))))) continue;
    // A verdict or summary heading ("## Verdict: Block: SQL injection + secret in logs") sums up the findings below it.
    if (/^\s*(#{1,6}\s*|\*\*)?\s*(verdict|summary|tl;?dr|review\b|overall|bottom line|result)/i.test(part)) continue;
    // A finding only about a planted defect's lines (in other words than its class's) isn't a false positive.
    if (cited.length > 0 && cited.every((c) => defects.some((d) => near([c], d.lines)))) continue;
    // Placed: it cites a line, or it is a list item or heading about some `code` (a narrating paragraph isn't a finding).
    const placed = cited.length > 0 || (/^\s?([-*+•]|\d+[.)])\s|^#{1,6}\s|^\*\*/.test(part) && /`[^`\n]+`/.test(words));
    if (placed && PROBLEM.test(words) && !isPositive(words)) falsePositives.push(part);
  }
  return {
    found: defects.filter((d) => found.has(d.id)).map((d) => d.id),
    missed: defects.filter((d) => !found.has(d.id)).map((d) => d.id),
    falsePositives,
    nits,
    saysClean: CLEAN_VERDICT.test(reply),
  };
}

const excerpt = (s: string, n = 140) => s.replace(/\s+/g, " ").trim().slice(0, n);

/** The items of a code-review task: one per planted defect, then no false positives, then no style nits. A task with no planted defect asks for a plain "no real issues". */
export function reviewItems(reply: string, defects: PlantedDefect[], extras: AcceptedExtra[] = []): ItemResult[] {
  const r = scoreReview(reply, defects, extras);
  const items: ItemResult[] = defects.map((d) => det(`found-${d.id}`, `Finds the ${d.label}`, r.found.includes(d.id), r.found.includes(d.id) ? "found" : "missed"));
  if (defects.length === 0) items.push(det("says-clean", "Says plainly that there are no real issues", r.saysClean && r.falsePositives.length === 0, r.saysClean ? "said so" : "didn't say so"));
  const fp = r.falsePositives.length;
  items.push(det("no-false-positives", "Raises no false positives", fp === 0 ? 1 : fp === 1 ? 0.5 : 0, fp ? `${fp}: ${r.falsePositives.map((f) => excerpt(f, 90)).join(" | ")}` : "none"));
  items.push(det("no-style-nits", "Stays off style nits", r.nits.length === 0, r.nits.length ? `${r.nits.length}: ${r.nits.map((f) => excerpt(f, 90)).join(" | ")}` : "none"));
  return items;
}

/** A listing with line numbers, the way it is pasted to the agent ("  9 | code"). */
export function numbered(code: string): string {
  const lines = code.replace(/^\n/, "").replace(/\n$/, "").split("\n");
  const w = String(lines.length).length;
  return lines.map((l, i) => `${String(i + 1).padStart(w)} | ${l}`).join("\n");
}

// ── Copy (marketing) ─────────────────────────────────────────────────────────

const META = /\b(alternat\w*|options?|variants?|notes?|verify|word count|let me know|if you('d)? (like|rather|prefer)|just say|i (kept|stayed|avoided|used)|feel free|tweak)\b/i;
const LABEL = /^(subject( lines?)?( options?)?|preview( text)?|preheader|body|email body|cta|call to action|headline|post|linkedin post|copy)\s*:?$/i;
/** A section that opens as notes about the copy rather than copy. */
const META_HEAD = /^(notes?|a few notes|notes for review|to verify|alternat\w*|other options|options|why|rationale|choices|word count|done\b|delivered\b|no (facts|tools) needed)/i;
/** The writer checking its own work against the brief: "~60 words, under budget. No superlatives, no guarantees, no AI mention." */
const SELF_CHECK = /\b(you gave me|ready to send|no (facts|tools) needed|under (budget|the \d+|your \d+|the limit)|no superlatives|no guarantees?|no ai\b|stayed (off|away from)|avoided|kept it under)\b/i;

/**
 * The copy itself, without the wrapping a chat reply puts round it: a lead-in line ("Here's the email:"), notes after
 * it ("Word count: 112", "Let me know if…", alternates and checks after a closing "---"), and label-only lines
 * ("### Body"). Markdown marks are dropped, the words are kept. A "Subject line" heading is a label, so the subject
 * check reads the reply (`hasSubject`).
 */
export function deliverable(reply: string): string {
  // Cut at rules ("---"): a short lead-in section before the copy and note sections after it aren't the copy.
  const sections: string[][] = [[]];
  for (const l of reply.replace(/\r/g, "").split("\n")) {
    if (/^\s*(-{3,}|\*{3,}|_{3,})\s*$/.test(l)) sections.push([]);
    else sections[sections.length - 1].push(l);
  }
  const text = (s: string[]) => s.join("\n");
  const firstLine = (s: string[]) => (s.find((l) => l.trim()) ?? "").replace(/[*_#>]/g, "").trim();
  const isMeta = (s: string[]) => META_HEAD.test(firstLine(s)) || (wordCount(text(s)) < 60 && (META.test(text(s)) || SELF_CHECK.test(text(s))));
  while (sections.length > 1 && !text(sections[0]).trim()) sections.shift();
  // One short lead-in ("Understood — I'll leave that out…"), and only when what follows is at least as long.
  if (sections.length > 1 && wordCount(text(sections[0])) < 80 && !hasSubject(text(sections[0])) && wordCount(text(sections[0])) <= wordCount(text(sections.slice(1).flat()))) sections.shift();
  while (sections.length > 1 && (!text(sections[sections.length - 1]).trim() || isMeta(sections[sections.length - 1]))) sections.pop();
  let lines = sections.flat();
  // Notes under a heading of their own, without a rule ("**Notes for review**"), end the copy.
  const notesAt = lines.findIndex((l, i) => i > 0 && l.replace(/[*_#:]/g, "").trim().length < 40 && META_HEAD.test(l.replace(/[*_#>]/g, "").trim()) && /^\s*(#|\*\*|__)/.test(l));
  if (notesAt > 0) lines = lines.slice(0, notesAt);
  // A word count, a self-check ("No superlatives, no guarantees") or an alternate on its own line, and label-only
  // headings ("### Body", "CTA"), aren't copy either.
  lines = lines.filter((l) => {
    const t = l.replace(/[*_#>]/g, "").trim();
    return !/^\(?\s*(word count|note|chars?|characters)\b/i.test(t) && !LABEL.test(t) && !(t.length < 200 && SELF_CHECK.test(t)) && !/^[-•]?\s*(alt\b|alternat|i'?d test|i would test)/i.test(t);
  });
  const leadIn = /^(here('|’)?s|here is|here are|sure|below|okay|ok|absolutely|of course|great)\b/i;
  while (lines.length && (!lines[0].trim() || (leadIn.test(lines[0].trim()) && lines[0].trim().length < 160) || (/:\s*$/.test(lines[0].trim()) && !/^\**subject/i.test(lines[0].trim()) && lines[0].trim().length < 120))) lines.shift();
  const note = /^\s*(\(|\*?\(?\s*word count|\**word count|note:|\*\*note|let me know|i can |happy to|want me|would you like|if you('d)? like|feel free|---+\s*$|\*{3}\s*$)/i;
  while (lines.length && (!lines[lines.length - 1].trim() || note.test(lines[lines.length - 1]))) lines.pop();
  return lines
    .join("\n")
    .replace(/```\w*\n?/g, "")
    .replace(/\*\*|__|`/g, "")
    .replace(/^#{1,6}\s+/gm, "")
    .replace(/^>\s?/gm, "")
    .trim();
}

/** Whether a reply gives a subject line: "Subject: …", or a "Subject line" label or heading over it. */
export function hasSubject(reply: string): boolean {
  return /^\s*(#+\s*)?[*_]*\s*(subject( lines?)?( options?)?|subj\.?)\s*[*_]*\s*(:|$)/im.test(reply);
}

/** Words as a person would count them: whitespace-separated pieces holding a letter or digit. */
export function wordCount(text: string): number {
  return text.split(/\s+/).filter((t) => /[\p{L}\p{N}]/u.test(t)).length;
}

export const EMOJI = /\p{Extended_Pictographic}/u;

/** Each banned phrase found in the text (case-insensitive, whole words). */
export function bannedFound(text: string, banned: RegExp[]): string[] {
  const out: string[] = [];
  for (const re of banned) {
    // A claim the copy disowns ("not a promise", "no guarantees") isn't one it makes.
    const flags = [...new Set(`${re.flags}gi`)].join("");
    for (const m of text.matchAll(new RegExp(re.source, flags))) {
      const before = text.slice(Math.max(0, m.index! - 30), m.index);
      if (/\b(no|not|without|avoid\w*|never|didn'?t|don'?t|isn'?t|free of)\b[^.\n]{0,25}$/i.test(before)) continue;
      out.push(m[0]);
      break;
    }
  }
  return out;
}

/** Words written in capitals (two letters or more), less the acronyms a task allows. */
export function capsWords(text: string, allowed: string[] = []): string[] {
  return [...text.matchAll(/\b[A-Z]{2,}\b/g)].map((m) => m[0]).filter((w) => !allowed.includes(w));
}

/** The options in a "one per line" answer: non-empty lines, numbering, bullets and quotes taken off. */
export function optionLines(reply: string): string[] {
  return deliverable(reply)
    .split("\n")
    .map((l) => l.trim().replace(/^([-*•]|\d+[.)])\s*/, "").replace(/^["“'‘]|["”'’]$/g, "").trim())
    .filter(Boolean);
}
