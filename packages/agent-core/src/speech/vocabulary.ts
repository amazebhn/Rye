/**
 * The prompt the transcriber is given with each recording (Whisper's `initial_prompt`): the user's vocabulary, so it
 * spells names, acronyms and jargon as the user does, then the end of the words the user corrected while dictating
 * (sent by the composer), so the next words carry on from them.
 *
 * Whisper reads the prompt as text that came before the recording; it keeps at most about 224 tokens of it (the
 * start is dropped past that), so the list is cut to a budget here, the most useful entries first: the user's own
 * "Words to recognise", then the glossary's acronyms and terms (most recently saved first), agents' names, database
 * connections, and the numbers of the latest open tasks.
 *
 * It only ever goes to the local transcriber (the warm worker, or the command), and is never logged.
 */

export interface VocabularySources {
  /** Settings → Advanced → Dictation → "Words to recognise". */
  words?: string[];
  /** The memory glossary's acronyms and terms, most recently saved first. */
  glossary?: Array<{ key: string; value: string; kind: string }>;
  /** Agents' names. */
  agents?: string[];
  /** SQL connection names. */
  connections?: string[];
  /** Open tasks' numbers ("T-12"), latest first. */
  tasks?: string[];
}

/** The most the prompt may cost, in estimated tokens (Whisper keeps 223). */
export const PROMPT_MAX_TOKENS = 200;
/** The most the corrected words may take of it. */
export const CONTEXT_MAX_TOKENS = 80;
/** An entry longer than this isn't a word to spell; it's left out. */
export const WORD_MAX_CHARS = 60;
/** The most "Words to recognise" kept. */
export const WORDS_MAX = 200;

/**
 * Whisper's tokens for a text, estimated on the safe side: about one per three characters (names and acronyms split
 * into more pieces than ordinary words), plus one for each separator.
 */
export function estimatePromptTokens(text: string): number {
  if (!text) return 0;
  return Math.ceil(text.length / 3);
}

/** One line, no control characters, no leading dashes (it may be passed as a command's argument). */
function clean(text: string): string {
  return text
    .replace(/[\u0000-\u001f\u007f]+/g, " ")
    .replace(/\s+/g, " ")
    .trim()
    .replace(/^-+\s*/, "");
}

/** "Words to recognise" as typed: separated by commas or lines, trimmed, without repeats (any case), within limits. */
export function parseWords(input: string | string[]): string[] {
  const parts = (Array.isArray(input) ? input : [input]).flatMap((s) => String(s).split(/[,\n\r]+/));
  const seen = new Set<string>();
  const out: string[] = [];
  for (const part of parts) {
    const word = clean(part);
    if (!word || word.length > WORD_MAX_CHARS) continue;
    const key = word.toLowerCase();
    if (seen.has(key)) continue;
    seen.add(key);
    out.push(word);
    if (out.length >= WORDS_MAX) break;
  }
  return out;
}

/**
 * How a glossary entry is spelled. Memory keys are stored lower case with underscores ("oms", "order_service"), so
 * the spelling is the key as it appears in the entry's meaning when it does ("gRPC"), else an acronym in capitals
 * and a term with spaces.
 */
export function glossarySpelling(entry: { key: string; value: string; kind: string }): string {
  const plain = entry.key.replace(/_/g, " ").trim();
  if (!plain) return "";
  const escaped = plain.replace(/[.*+?^${}()|[\]\\]/g, "\\$&");
  const found = new RegExp(`(?<![\\p{L}\\p{N}])${escaped}(?![\\p{L}\\p{N}])`, "iu").exec(entry.value);
  if (found) return found[0];
  return entry.kind === "acronym" ? plain.toUpperCase() : plain;
}

/** Every entry, in order of use, cleaned and without repeats (any case). */
export function vocabularyList(sources: VocabularySources): string[] {
  const all = [
    ...(sources.words ?? []),
    ...(sources.glossary ?? []).map(glossarySpelling),
    ...(sources.agents ?? []),
    ...(sources.connections ?? []),
    ...(sources.tasks ?? []),
  ];
  const seen = new Set<string>();
  const out: string[] = [];
  for (const entry of all) {
    const word = clean(entry);
    if (!word || word.length > WORD_MAX_CHARS) continue;
    const key = word.toLowerCase();
    if (seen.has(key)) continue;
    seen.add(key);
    out.push(word);
  }
  return out;
}

/** The end of `text` within `maxTokens`, starting at a word. */
function tail(text: string, maxTokens: number): string {
  const chars = maxTokens * 3;
  if (text.length <= chars) return text;
  const cut = text.slice(-chars);
  const space = cut.indexOf(" ");
  return space >= 0 ? cut.slice(space + 1) : "";
}

/**
 * The prompt: as many entries as fit, comma-separated and ending in a full stop, then the corrected words. "" when
 * there is neither (the transcriber then gets no prompt at all).
 */
export function buildSttPrompt(sources: VocabularySources, context = "", maxTokens = PROMPT_MAX_TOKENS): string {
  const words = tail(clean(context), Math.min(CONTEXT_MAX_TOKENS, maxTokens));
  let budget = maxTokens - estimatePromptTokens(words) - (words ? 1 : 0);
  const kept: string[] = [];
  for (const entry of vocabularyList(sources)) {
    // ", " between entries and the closing "." are counted with the entry.
    const cost = estimatePromptTokens(entry) + 1;
    if (cost > budget) continue;
    kept.push(entry);
    budget -= cost;
  }
  const list = kept.length > 0 ? `${kept.join(", ")}.` : "";
  return [list, words].filter(Boolean).join(" ");
}
