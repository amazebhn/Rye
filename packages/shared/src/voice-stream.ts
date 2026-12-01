/**
 * Voice mode speaks a reply while it streams (apps/web voice/VoiceBar.tsx): this turns the reply's tokens into
 * speakable sentences as soon as each is complete. Pure and deterministic: however the text is cut into chunks,
 * the same sentences come out (tested in packages/agent-core/tests/voice-stream.test.ts).
 *
 * - A sentence is complete at `.`, `!`, `?` or `…` followed by whitespace (not inside an unclosed link, code span or
 *   emphasis, and not after an abbreviation), at the end of a heading, list item or quote line, at a blank line, or
 *   at the end of the reply. Each is cleaned with `speakableText` only once it's whole, so a link or emphasis split
 *   across chunks is never spoken half-cleaned.
 * - Never spoken: `<think>…</think>` / `<thinking>…</thinking>` (held back from the opening tag until the closing
 *   one, then dropped); fenced code blocks and tables (one note at the end: "I've put a table in the chat."); text
 *   that could be a tool call written as text (a line starting with `{`, `[{`, `<|python_tag|>`; a step that starts
 *   with one, or with a ```json fence, is dropped whole).
 * - Steps: the model writes, calls tools, writes again. `toolCall()` says what this step wrote was narration before
 *   a tool call: it returns the step whose sentences the speaker should drop if they haven't started playing, and
 *   nothing more is taken from that step. `step()` starts the next one (`iter_start`).
 */

import { speakableText } from "./voice";

export interface StreamedSentence {
  /** Cleaned for speech. */
  text: string;
  /** The step (model call) it came from, for `toolCall()`. */
  step: number;
}

type Omitted = "table" | "code" | "chart" | "diagram";
const NOTES: Record<Omitted, string> = {
  table: "I've put a table in the chat.",
  code: "I've put the code in the chat.",
  chart: "I've put a chart in the chat.",
  diagram: "I've put a diagram in the chat.",
};

type LineKind = "prose" | "block" | "blank" | "fence" | "table" | "json" | "rule";

/** Words a step's first clause needs before it is spoken on its own (shorter ones wait for more). */
const FIRST_CLAUSE_WORDS = 4;
const THINK_OPEN = /<think(?:ing)?>/i;
const THINK_CLOSE = /<\/think(?:ing)?>/i;
const THINK_PREFIXES = ["<think>", "<thinking>", "</think>", "</thinking>"];
const PYTHON_TAG = "<|python_tag|>";
const ABBREVIATION = /\b(?:e\.g|i\.e|etc|vs|mr|mrs|ms|dr|st|no|approx|incl|fig)\.$/i;
/** "J. Smith", "U.S." */
const INITIAL = /(?:^|[\s(.])[A-Z]\.$/;

/** Whether `tail` could still grow into one of `words` (case-insensitive). */
const couldBecome = (tail: string, words: string[]) => words.some((w) => w.startsWith(tail.toLowerCase()) && tail.length < w.length);

/** How a line reads, from its start; "wait" until there's enough of it to tell. */
function classify(text: string, complete: boolean): LineKind | "wait" {
  const t = text.trimStart();
  if (!t) return complete ? "blank" : "wait";
  if (/^(`{3,}|~{3,})/.test(t)) return "fence";
  if (!complete && /^(`{1,2}|~{1,2})$/.test(t)) return "wait";
  if (t.startsWith("|")) return "table";
  if (t.startsWith("{") || /^\[\s*[{["]/.test(t) || t.startsWith(PYTHON_TAG)) return "json";
  if (!complete && (t === "[" || couldBecome(t, [PYTHON_TAG]))) return "wait";
  if (/^([-*_])(\s*\1){2,}\s*$/.test(t)) return complete ? "rule" : "wait";
  if (!complete && /^[-*_+#>\d.)\s]+$/.test(t) && t.length < 8) return "wait";
  if (/^#{1,6}\s/.test(t) || /^>/.test(t) || /^(?:[-*+]|\d{1,3}[.)])\s/.test(t)) return "block";
  return "prose";
}

/** Inline markup still open at the end of `text`: a sentence can't end inside a link, code span or emphasis. */
function unbalanced(text: string): boolean {
  const count = (s: string) => text.split(s).length - 1;
  return (
    count("`") % 2 === 1 ||
    count("**") % 2 === 1 ||
    count("~~") % 2 === 1 ||
    count("[") > count("]") ||
    count("(") > count(")")
  );
}

export class SpeechStream {
  private stepNo = 1;
  private muted = false;
  private suppressed = false;
  private visible = false;
  /** The line being read is the step's first visible one. */
  private firstLine = false;
  private raw = "";
  private inThink = false;
  private line = "";
  private kind: LineKind | null = null;
  private mode: "text" | "fence" | "json" = "text";
  private fence = "";
  private para = "";
  private omitted = new Set<Omitted>();
  private stepOmitted = new Set<Omitted>();
  private said = new Set<Omitted>();
  private out: StreamedSentence[] = [];
  /** Something of this step has been spoken (so later text waits for whole sentences; see firstClause). */
  private spokeInStep = false;

  /** The next step of the reply (the model is called again after tools). Unfinished text from the last one is dropped. */
  step(): void {
    this.stepNo += 1;
    this.resetStep();
    this.muted = false;
  }

  /** The model called a tool: this step's text was narration. Returns the step whose queued sentences to drop. */
  toolCall(): number {
    for (const kind of this.stepOmitted) this.omitted.delete(kind);
    this.resetStep();
    this.muted = true;
    return this.stepNo;
  }

  /** Streamed reply text in; the sentences it completed out. */
  push(chunk: string): StreamedSentence[] {
    this.out = [];
    if (this.muted || this.suppressed) return [];
    this.raw += chunk;
    this.feed(this.withoutThinking());
    return this.out;
  }

  /** The reply is final: its last sentence, then one note for each kind of thing left out. */
  end(): StreamedSentence[] {
    this.out = [];
    if (!this.muted && !this.suppressed) {
      if (!this.inThink) {
        // A partial tag that never completed is just text.
        const rest = this.raw;
        this.raw = "";
        this.feed(rest);
      }
      if (this.mode === "text") this.feed("\n\n");
    }
    for (const kind of Object.keys(NOTES) as Omitted[]) {
      if (this.omitted.has(kind) && !this.said.has(kind)) {
        this.said.add(kind);
        this.out.push({ text: NOTES[kind], step: this.stepNo });
      }
    }
    this.resetStep();
    return this.out;
  }

  private resetStep() {
    this.raw = "";
    this.inThink = false;
    this.line = "";
    this.kind = null;
    this.mode = "text";
    this.para = "";
    this.suppressed = false;
    this.visible = false;
    this.spokeInStep = false;
    this.stepOmitted.clear();
  }

  private omit(kind: Omitted) {
    if (!this.omitted.has(kind)) this.stepOmitted.add(kind);
    this.omitted.add(kind);
  }

  /** Removes thinking blocks from the raw stream; holds back a tag that may still be arriving. */
  private withoutThinking(): string {
    let visible = "";
    for (;;) {
      if (this.inThink) {
        const close = THINK_CLOSE.exec(this.raw);
        if (!close) {
          const lt = this.raw.lastIndexOf("<");
          this.raw = lt >= 0 && couldBecome(this.raw.slice(lt), THINK_PREFIXES) ? this.raw.slice(lt) : "";
          return visible;
        }
        this.raw = this.raw.slice(close.index + close[0].length);
        this.inThink = false;
        continue;
      }
      const open = THINK_OPEN.exec(this.raw);
      if (open) {
        visible += this.raw.slice(0, open.index);
        this.raw = this.raw.slice(open.index + open[0].length);
        this.inThink = true;
        continue;
      }
      const lt = this.raw.lastIndexOf("<");
      if (lt >= 0 && couldBecome(this.raw.slice(lt), THINK_PREFIXES)) {
        visible += this.raw.slice(0, lt);
        this.raw = this.raw.slice(lt);
      } else {
        visible += this.raw;
        this.raw = "";
      }
      return visible;
    }
  }

  private feed(text: string) {
    this.line += text;
    for (;;) {
      if (this.suppressed) {
        this.line = "";
        return;
      }
      const nl = this.line.indexOf("\n");
      const complete = nl >= 0;
      const current = complete ? this.line.slice(0, nl) : this.line;
      const rest = complete ? this.line.slice(nl + 1) : "";

      if (this.mode === "fence") {
        if (!complete) return;
        if (current.trim().startsWith(this.fence)) this.mode = "text";
        this.line = rest;
        continue;
      }
      if (this.mode === "json") {
        if (!complete) return;
        if (!current.trim()) this.mode = "text";
        this.line = rest;
        continue;
      }

      if (this.kind === null) {
        const kind = classify(current, complete);
        if (kind === "wait") return;
        this.kind = kind;
        this.firstLine = kind !== "blank" && !this.visible;
        if (this.firstLine) {
          this.visible = true;
          // A step that opens with a tool call written as text is a tool call, not an answer (a ```json fence: below).
          if (kind === "json") {
            this.omit("code");
            this.suppressed = true;
            continue;
          }
        }
        // A heading, list item or quote starts a sentence of its own.
        if (kind === "block") this.sentence(true);
      }

      switch (this.kind) {
        case "blank":
        case "rule":
          if (!complete) return;
          this.sentence(true);
          break;
        case "fence": {
          if (!complete) return;
          const m = /^\s*(`{3,}|~{3,})\s*([\w+-]*)/.exec(current)!;
          const lang = m[2].toLowerCase();
          this.omit(lang === "chart" ? "chart" : lang === "mermaid" ? "diagram" : "code");
          if (this.firstLine && lang === "json") {
            this.suppressed = true;
            continue;
          }
          this.sentence(true);
          this.fence = m[1];
          this.mode = "fence";
          break;
        }
        case "table":
          if (!complete) return;
          this.omit("table");
          this.sentence(true);
          break;
        case "json":
          if (!complete) return;
          this.omit("code");
          this.sentence(true);
          this.mode = "json";
          break;
        case "block":
        case "prose":
          this.para += current;
          if (!complete) {
            this.line = "";
            this.sentence(false);
            return;
          }
          if (this.kind === "block") this.sentence(true);
          else {
            this.para += "\n";
            this.sentence(false);
          }
          break;
      }
      this.line = rest;
      this.kind = null;
    }
  }

  /** Where the first complete sentence of `para` (from `from`) ends, or -1. */
  private sentenceEnd(from: number): number {
    const ends = /[.!?…]+["'”’)\]*_~]*(?=\s)/g;
    ends.lastIndex = from;
    let m: RegExpExecArray | null;
    while ((m = ends.exec(this.para))) {
      const end = m.index + m[0].length;
      const candidate = this.para.slice(from, end);
      if (m[0] === "." && (ABBREVIATION.test(candidate) || INITIAL.test(candidate))) continue;
      if (unbalanced(candidate)) continue;
      return end;
    }
    return -1;
  }

  /**
   * The step's first words go out at the first clause (a comma, semicolon, colon or dash followed by a space,
   * after at least FIRST_CLAUSE_WORDS words) rather than waiting for the whole first sentence, so speech starts
   * sooner. Only clauses before the first sentence end count, so the result doesn't depend on chunking.
   */
  private firstClause(): number {
    if (this.spokeInStep) return -1;
    const limit = this.sentenceEnd(0);
    const clauses = /[,;:—–](?=\s)/g;
    let m: RegExpExecArray | null;
    while ((m = clauses.exec(this.para)) && (limit < 0 || m.index < limit)) {
      const candidate = this.para.slice(0, m.index + 1);
      if (candidate.trim().split(/\s+/).length < FIRST_CLAUSE_WORDS || unbalanced(candidate)) continue;
      return m.index + 1;
    }
    return -1;
  }

  /** Takes the complete sentences out of the paragraph; with `all`, the rest of it too (a block ended). */
  private sentence(all: boolean) {
    let from = 0;
    const clause = this.firstClause();
    if (clause > 0) {
      this.emit(this.para.slice(0, clause));
      from = clause;
    }
    for (let end = this.sentenceEnd(from); end >= 0; end = this.sentenceEnd(from)) {
      this.emit(this.para.slice(from, end));
      from = end;
    }
    this.para = this.para.slice(from).replace(/^\s+/, "");
    if (all) {
      this.emit(this.para);
      this.para = "";
    }
  }

  private emit(markdown: string) {
    const text = markdown.trim() ? speakableText(markdown.replace(/\s*\n\s*/g, " ")) : "";
    if (!text) return;
    this.spokeInStep = true;
    this.out.push({ text, step: this.stepNo });
  }
}
