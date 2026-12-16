/**
 * Voice mode's text rules (the web app's `voice/`), kept pure so they are tested with the backend tests
 * (`packages/agent-core/tests/voice.test.ts`): what of a reply is spoken, how it is cut into sentences for
 * text-to-speech, and how a spoken answer is matched to a question's or an approval's options.
 *
 * Replies are asked to be speakable at the source (the `voice: true` turn note, agent-core turn-context.ts);
 * `speakableText` only cleans up what still slips through.
 */

// A fenced block up to its closing fence, or to the end of the text when it never closes.
const FENCE_RE = /^([ \t]*)(`{3,}|~{3,})[ \t]*([\w+-]*)[^\n]*(?:\n[\s\S]*?(?:\n[ \t]*\2[^\S\n]*(?=\n|$)|(?![\s\S]))|(?![\s\S]))/gm;
const TABLE_SEPARATOR_RE = /^\s*\|?\s*:?-{2,}:?\s*(\|\s*:?-{2,}:?\s*)*\|?\s*$/;
const EMOJI_RE = /[\p{Extended_Pictographic}\u{1F1E6}-\u{1F1FF}\u{1F3FB}-\u{1F3FF}️‍⃣]/gu;
const URL_RE = /\bhttps?:\/\/[^\s)>\]]+/g;

/** What was left out of the spoken text, said once at the end ("I've put a table in the chat."). */
type Omitted = "table" | "code" | "chart" | "diagram";

const OMITTED_NOTE: Record<Omitted, string> = {
  table: "I've put a table in the chat.",
  code: "I've put the code in the chat.",
  chart: "I've put a chart in the chat.",
  diagram: "I've put a diagram in the chat.",
};

/** Ends a line that becomes a sentence of its own (a heading, a list item) with a full stop if it has none. */
function asSentence(text: string): string {
  const t = text.trim();
  if (!t) return "";
  return /[.!?…:;,]$/.test(t) ? t : `${t}.`;
}

/** Inline markdown to plain words: links to their text, emphasis and code marks dropped, Rye's markers to their titles. */
function plainInline(text: string): string {
  return (
    text
      // Images say nothing useful aloud.
      .replace(/!\[[^\]]*\]\([^)]*\)/g, "")
      // Rye's references: [[sop:12|Restart the worker]] → its title; [rye:artifact:…] markers vanish.
      .replace(/\[\[(?:sop|skill|knowledge):[^\]|]*\|([^\]]+)\]\]/g, "$1")
      .replace(/\[\[(?:sop|skill|knowledge):([^\]]+)\]\]/g, "$1")
      .replace(/\[rye:[^\]]*\]/g, "")
      .replace(/\[([^\]]+)\]\([^)]*\)/g, "$1")
      .replace(/\[([^\]]+)\]\[[^\]]*\]/g, "$1")
      .replace(/<(https?:\/\/[^>]+)>/g, "a link")
      .replace(URL_RE, "a link")
      .replace(/<\/?[a-zA-Z][^>]*>/g, "")
      .replace(/`([^`]+)`/g, "$1")
      .replace(/(\*\*|__)(?=\S)([\s\S]*?\S)\1/g, "$2")
      .replace(/(?<![\w*])(\*|_)(?=\S)([\s\S]*?\S)\1(?![\w*])/g, "$2")
      .replace(/~~(?=\S)([\s\S]*?\S)~~/g, "$1")
      // An agent's tag reads as its name.
      .replace(/(^|\s)@([a-z0-9][\w-]*)/gi, "$1$2")
      .replace(EMOJI_RE, "")
  );
}

/**
 * The words to say for a reply written in Markdown: headings, list items and quotes become sentences, links
 * their text, emphasis and inline code plain words; code blocks, charts, diagrams and tables are left out with a
 * short note at the end ("I've put a table in the chat."), and emoji and bare URLs are dropped. Whitespace is
 * collapsed to single spaces.
 */
export function speakableText(markdown: string): string {
  // A reply that is JSON (a small model writing out a tool call, often not even valid) isn't read out brace by brace.
  const whole = markdown.trim();
  if (/^(?:\{\s*"|\[\s*[{["]|<\|python_tag\|>)/.test(whole)) return OMITTED_NOTE.code;
  if (/^[[{]/.test(whole)) {
    try {
      JSON.parse(whole);
      return OMITTED_NOTE.code;
    } catch {
      // Prose that happens to start with a bracket.
    }
  }
  const omitted = new Set<Omitted>();
  let text = markdown.replace(/\r\n?/g, "\n");
  text = text.replace(FENCE_RE, (_match, _indent: string, _fence: string, lang: string) => {
    const l = lang.toLowerCase();
    omitted.add(l === "chart" ? "chart" : l === "mermaid" ? "diagram" : "code");
    return "\n";
  });

  const lines = text.split("\n");
  const out: string[] = [];
  for (let i = 0; i < lines.length; i++) {
    const line = lines[i];
    // A table: a row of cells followed by a separator row, then rows until one without a pipe.
    if (line.includes("|") && i + 1 < lines.length && TABLE_SEPARATOR_RE.test(lines[i + 1]) && lines[i + 1].includes("-")) {
      omitted.add("table");
      i += 1;
      while (i + 1 < lines.length && lines[i + 1].includes("|") && lines[i + 1].trim()) i += 1;
      out.push("");
      continue;
    }
    const trimmed = line.trim();
    if (!trimmed) {
      out.push("");
      continue;
    }
    // A paragraph of raw JSON (a tool call written out as text) is left out like a code block.
    if (/^(?:\{\s*"|\[\s*\{)/.test(trimmed)) {
      omitted.add("code");
      while (i + 1 < lines.length && lines[i + 1].trim()) i += 1;
      out.push("");
      continue;
    }
    // Rules and lone emphasis lines carry nothing to say.
    if (/^([-*_])(\s*\1){2,}$/.test(trimmed)) continue;
    const heading = /^#{1,6}\s+(.*?)\s*#*$/.exec(trimmed);
    if (heading) {
      out.push(asSentence(plainInline(heading[1])));
      continue;
    }
    const quote = /^>+\s?(.*)$/.exec(trimmed);
    const body = quote ? quote[1] : trimmed;
    const item = /^(?:[-*+]|\d{1,3}[.)])\s+(?:\[[ xX]\]\s+)?(.*)$/.exec(body);
    if (item) {
      out.push(asSentence(plainInline(item[1])));
      continue;
    }
    out.push(plainInline(body));
  }

  // Paragraph breaks end a sentence when the paragraph didn't (a line like "Summary" before its text).
  const paragraphs = out
    .join("\n")
    .split(/\n{2,}/)
    .map((p) => p.replace(/\s*\n\s*/g, " ").replace(/\s+/g, " ").trim())
    .filter(Boolean);
  const spoken = paragraphs.map((p, i) => (i < paragraphs.length - 1 ? asSentence(p) : p)).join(" ");
  const notes = (Object.keys(OMITTED_NOTE) as Omitted[]).filter((kind) => omitted.has(kind)).map((kind) => OMITTED_NOTE[kind]);
  return [spoken.replace(/\s+([.,!?;:])/g, "$1").replace(/([.!?])\.+/g, "$1"), ...notes].filter(Boolean).join(" ").trim();
}

/** Common abbreviations whose full stop doesn't end a sentence. */
const ABBREVIATIONS = /(?:\b(?:e\.g|i\.e|etc|vs|mr|mrs|ms|dr|st|no|approx|incl|min|max|sec)|\b[A-Z])\.$/i;

/**
 * Cuts speakable text into pieces for text-to-speech, one sentence each where possible, so the first audio starts
 * quickly and the next piece is synthesised while the current one plays. A sentence longer than `maxChars` is cut
 * at a comma, semicolon or dash (else at a space); the first piece is kept shorter (`firstMaxChars`) since the
 * listener waits for it.
 */
export function splitSentences(text: string, maxChars = 220, firstMaxChars = 120): string[] {
  const clean = text.replace(/\s+/g, " ").trim();
  if (!clean) return [];
  const sentences: string[] = [];
  let start = 0;
  const re = /[.!?…]+["')\]]*(?=\s|$)/g;
  let m: RegExpExecArray | null;
  while ((m = re.exec(clean))) {
    const end = m.index + m[0].length;
    const piece = clean.slice(start, end);
    if (m[0] === "." && ABBREVIATIONS.test(piece)) continue;
    sentences.push(piece.trim());
    start = end;
  }
  if (start < clean.length) sentences.push(clean.slice(start).trim());

  const pieces: string[] = [];
  for (const sentence of sentences.filter(Boolean)) {
    let rest = sentence;
    for (;;) {
      const limit = pieces.length === 0 ? firstMaxChars : maxChars;
      if (rest.length <= limit) break;
      const window = rest.slice(0, limit);
      // Cut after a clause mark if there's one past the first third, else at the last space.
      const minCut = Math.floor(limit / 3);
      let cut = Math.max(window.lastIndexOf(", "), window.lastIndexOf("; "), window.lastIndexOf(" – "), window.lastIndexOf(" — "));
      if (cut < minCut) cut = window.lastIndexOf(" ");
      if (cut < minCut) cut = limit;
      pieces.push(rest.slice(0, cut + (rest[cut] === "," || rest[cut] === ";" ? 1 : 0)).trim());
      rest = rest.slice(cut + 1).trim();
    }
    if (rest) pieces.push(rest);
  }
  return pieces;
}

const ONES = ["zero", "one", "two", "three", "four", "five", "six", "seven", "eight", "nine", "ten", "eleven", "twelve",
  "thirteen", "fourteen", "fifteen", "sixteen", "seventeen", "eighteen", "nineteen", "twenty"];

/** 0–20 as words, other numbers as digits (text-to-speech reads those fine). */
export function numberWord(n: number): string {
  return Number.isInteger(n) && n >= 0 && n <= 20 ? ONES[n] : String(n);
}

/** "A", "A or B", "A, B, or C". */
function spokenList(items: string[]): string {
  if (items.length <= 1) return items[0] ?? "";
  if (items.length === 2) return `${items[0]} or ${items[1]}`;
  return `${items.slice(0, -1).join(", ")}, or ${items[items.length - 1]}`;
}

/** A question the agent asked, as voice mode says it. */
export interface SpokenPromptInput {
  type: "yesno" | "choice" | "text";
  question: string;
  options?: string[];
}

/** Most options read out after a question; more than this and only the question is said (they're on screen). */
export const SPOKEN_OPTIONS_MAX = 4;

/** How an approval's option is said aloud. */
function spokenApprovalOption(option: string): string {
  if (option === "Allow once") return "allow once";
  if (option === "Deny") return "deny";
  if (option === "Cancel") return "cancel";
  if (option === "Add MCP server") return "add it";
  if (/read-only tools/i.test(option)) return "allow read-only tools for this session";
  if (/for this session$/i.test(option)) return "allow for this session";
  return option.toLowerCase();
}

/**
 * What to say for a question or an approval the run ended on: the question (without an approval's raw arguments),
 * then, for an approval, what can be answered ("Allow once, allow for this session, or deny?"), and for a question
 * with a few options, the options.
 */
export function promptSpeech(prompt: SpokenPromptInput, approval: boolean): string {
  const marker = prompt.question.indexOf("\n\nArguments:");
  const question = speakableText(marker === -1 ? prompt.question : prompt.question.slice(0, marker));
  const options = prompt.options ?? [];
  if (approval) {
    const said = options.map(spokenApprovalOption);
    const list = spokenList(said);
    return `${question} ${list.charAt(0).toUpperCase()}${list.slice(1)}?`.trim();
  }
  if (prompt.type === "choice" && options.length > 1 && options.length <= SPOKEN_OPTIONS_MAX) {
    return `${question} ${spokenList(options.map((o) => plainInline(o)))}?`.trim();
  }
  return question;
}

/** Said when a run pauses at the tool-round limit. */
export function pauseSpeech(rounds: number): string {
  return `I've done ${numberWord(rounds)} steps so far. Want me to keep going?`;
}

/** Said when a run fails. */
export const ERROR_SPEECH = "Sorry, something went wrong there.";

/** Lowercase words without punctuation, apostrophes kept ("don't"). */
export function normalizeSpoken(text: string): string {
  return text
    .toLowerCase()
    .replace(/[’‘]/g, "'")
    .replace(/[^\p{L}\p{N}'\s-]/gu, " ")
    .replace(/\s+/g, " ")
    .trim();
}

const STOP_RE = /^(?:(?:ok(?:ay)?|please|rye|hey rye)\s+)*(?:stop|cancel)(?:\s+(?:it|that|this|now|please|rye|the run|stop|cancel))*$/;

/** "stop" or "cancel" on its own (a filler word or two allowed): stops the run instead of being sent. */
export function isStopCommand(transcript: string): boolean {
  return STOP_RE.test(normalizeSpoken(transcript));
}

const YES_RE = /^(?:yes|yeah|yep|yup|sure|ok|okay|continue|keep going|go on|go ahead|carry on|please do|do it|please continue|yes please|sure go ahead)(?:\s+(?:please|thanks|thank you|go ahead|keep going|continue))*$/;

/** A plain "yes, keep going" to a run paused at the tool-round limit (sent as Continue). */
export function isContinueReply(transcript: string): boolean {
  return YES_RE.test(normalizeSpoken(transcript));
}

const DENY_WORDS = /\b(?:no|nope|nah|deny|denied|reject|block|cancel|stop|never|don't|dont|do not)\b/;
const NEGATED_ALLOW = /\b(?:don't|dont|do not|not|never)\s+(?:allow|approve|do it|go ahead|run it)\b/;
const SESSION_WORDS = /\b(?:always|for this session|for the session|this session|the whole session|every time|from now on|for now on)\b/;
const ALLOW_WORDS = /\b(?:yes|yeah|yep|yup|allow|allowed|sure|ok|okay|go ahead|do it|run it|approve|approved|fine|please do|once|add it)\b/;

export type ApprovalMatch = { kind: "option"; option: string } | { kind: "unclear" };

/**
 * Matches a spoken answer to an approval's options: "yes", "allow", "sure" → the first allowing option (Allow
 * once, or Add MCP server); "always", "for this session" → the session option ("read-only" picks the read-only
 * one when offered); "no", "deny", "don't" → Deny (or Cancel). Anything mixed or unrecognised is `unclear`, and
 * voice mode asks again.
 */
export function matchApproval(transcript: string, options: string[]): ApprovalMatch {
  const said = normalizeSpoken(transcript);
  if (!said) return { kind: "unclear" };
  const denial = options.find((o) => o === "Deny" || o === "Cancel");
  const allowing = options.filter((o) => o !== denial);
  const sessionOptions = allowing.filter((o) => /for this session$/i.test(o));
  const negatedAllow = NEGATED_ALLOW.test(said);
  const deny = negatedAllow || DENY_WORDS.test(said);
  const session = SESSION_WORDS.test(said) || /\bread[ -]?only\b/.test(said);
  const allow = !negatedAllow && ALLOW_WORDS.test(said.replace(NEGATED_ALLOW, ""));

  if (deny && !allow && !session) return denial ? { kind: "option", option: denial } : { kind: "unclear" };
  if (deny) return { kind: "unclear" };
  if (session) {
    if (sessionOptions.length === 0) return { kind: "unclear" };
    const readOnly = sessionOptions.find((o) => /read-only/i.test(o));
    const wantsReadOnly = /\bread[ -]?only\b/.test(said);
    if (wantsReadOnly) return readOnly ? { kind: "option", option: readOnly } : { kind: "unclear" };
    return { kind: "option", option: sessionOptions.find((o) => o !== readOnly) ?? sessionOptions[0] };
  }
  if (allow) {
    const first = allowing.find((o) => !/for this session$/i.test(o)) ?? allowing[0];
    return first ? { kind: "option", option: first } : { kind: "unclear" };
  }
  return { kind: "unclear" };
}

/** What voice mode asks when an approval answer wasn't clear. */
export function approvalRetrySpeech(options: string[]): string {
  const list = spokenList(options.map(spokenApprovalOption));
  return `Sorry, I didn't catch that. Should I ${list}?`;
}

const ORDINALS: Record<string, number> = {
  first: 1, one: 1, "1": 1, "1st": 1,
  second: 2, two: 2, "2": 2, "2nd": 2,
  third: 3, three: 3, "3": 3, "3rd": 3,
  fourth: 4, four: 4, "4": 4, "4th": 4,
  fifth: 5, five: 5, "5": 5, "5th": 5,
  last: -1,
};

/**
 * A spoken answer to a question with options, matched to one when it clearly names it: the option's own words
 * ("staging"), its position ("the second one", "option 2"), or, for two options where the second declines
 * (Cancel, No), a plain yes or no. Undefined when it names none or several; voice mode then sends the transcript
 * as the answer, as typing would.
 */
export function matchChoice(transcript: string, options: string[]): string | undefined {
  const said = normalizeSpoken(transcript);
  if (!said || options.length === 0) return undefined;
  const exact = options.find((o) => normalizeSpoken(o) === said);
  if (exact) return exact;
  const ordinal = /^(?:the\s+)?(?:option\s+|number\s+)?(first|second|third|fourth|fifth|last|one|two|three|four|five|[1-5](?:st|nd|rd|th)?)(?:\s+one|\s+option)?(?:\s+please)?$/.exec(said);
  if (ordinal) {
    const n = ORDINALS[ordinal[1]];
    const option = n === -1 ? options[options.length - 1] : options[n - 1];
    if (option) return option;
  }
  const named = options.filter((o) => {
    const words = normalizeSpoken(o);
    return words.length >= 3 && new RegExp(`(?:^|\\s)${words.replace(/[.*+?^${}()|[\]\\]/g, "\\$&")}(?:\\s|$)`).test(said);
  });
  if (named.length === 1) return named[0];
  if (options.length === 2 && /^(?:cancel|no|deny|stop|not now)$/i.test(options[1])) {
    if (/^(?:yes|yeah|yep|sure|ok|okay|go ahead|do it|please do)(?:\s+please)?$/.test(said)) return options[0];
    if (/^(?:no|nope|nah|no thanks|not now|cancel|don't)$/.test(said)) return options[1];
  }
  return undefined;
}

/**
 * Whether a transcript is most likely Rye's own voice picked up by the microphone (echo cancellation can miss):
 * at least three words, nearly all of them among the words just spoken.
 */
export function isLikelyEcho(transcript: string, spoken: string): boolean {
  const heard = normalizeSpoken(transcript).split(" ").filter(Boolean);
  if (heard.length < 3) return false;
  const said = new Set(normalizeSpoken(spoken).split(" ").filter(Boolean));
  if (said.size === 0) return false;
  const overlap = heard.filter((w) => said.has(w)).length / heard.length;
  return overlap >= 0.8;
}
