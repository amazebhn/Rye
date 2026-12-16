/**
 * PII mode: one chat's guard (docs/design/pii-mode.md §3).
 *
 * A `PiiScope` is what stands between a chat and a hosted model for the length of one run:
 *
 * - **Outbound** (`guard`): every piece of text in a request (the system prompt, each message, each
 *   tool result, tool-call arguments in the history) has its personal data replaced by the chat's
 *   tokens. Known values (the vault) are matched first, then the patterns. Tokenizing is a pure
 *   function of the text and the vault, and text that is already tokenized comes out unchanged, so
 *   the history a model is sent is byte-for-byte the same from turn to turn (prompt caching, the
 *   Claude harness's session) until a value that was missed earlier becomes known: that is a
 *   **late catch**, counted and masked from then on.
 * - **Inbound** (`wrapStream`, `restoreMessage`): what the model writes has its tokens swapped back
 *   for the user. Streamed text goes through `StreamRestorer`, which holds back the end of the text
 *   while it could still be part of a token. Tool-call arguments are restored value by value in the
 *   parsed JSON, and only for tools that run on this machine (the tool's policy).
 * - A token the model wrote that this chat never issued is left as written and counted.
 *
 * What can't be checked (an image, a block Rye can't read as text) is where strictness applies:
 * `block` refuses the request (`PiiBlockedError`), `warn` sends it and notes it on the reply.
 */

import {
  createAssistantMessageEventStream,
  type AssistantMessage,
  type AssistantMessageEvent,
  type AssistantMessageEventStream,
  type Context,
  type Message,
  type Tool,
  type ToolCall,
} from "@earendil-works/pi-ai";
import { emptyPiiStats, type PiiDateMode, type PiiEmailForm, type PiiStrictness, type PiiToolPolicy, type PiiTurnStats, type PiiTypeKey } from "@rye/shared";
import { detect, emailPieces, resolveSpans, type CompiledPattern, type DetectConfig, type Span } from "./detectors.js";
import { StreamRestorer, looksLikeSql, restoreSqlText, restoreText, scanTokens, type TokenLookup, type TokenMatch } from "./tokens.js";
import { worthMasking, type ChatVault, type ValueSource, type VaultEntry } from "./vault.js";

/** Which built-in setting turns a token type on or off. Types not listed (custom patterns, "PII") are always on. */
const TYPE_SWITCH: Record<string, PiiTypeKey> = {
  EMAIL: "email",
  PHONE: "phone",
  CARD: "card",
  IBAN: "iban",
  SSN: "ssn",
  IP: "ip",
  PERSON: "person",
  ADDRESS: "address",
};

export interface ScopeConfig {
  types: ReadonlySet<PiiTypeKey>;
  /** An email as tokens for its parts (`<EMAILPART_k7_4>.<EMAILPART_k7_5>@<DOMAIN_k7_6>`), or one token. */
  emailForm: PiiEmailForm;
  dates: PiiDateMode;
  custom: readonly CompiledPattern[];
  strictness: PiiStrictness;
  maskLocalModels: boolean;
  /** A tool's policy, by its name. */
  toolPolicy: (toolName: string) => PiiToolPolicy;
  /** Every token type this chat can issue: the built-ins and the custom patterns' names. */
  knownTypes: ReadonlySet<string>;
}

/** What a chat keeps between its runs, in this process. */
export interface ScopeMemory {
  /**
   * Text sent in this process, by hash → how many values were masked in it then. A piece of text
   * seen again with more to mask means a value was caught late.
   */
  sent: Map<number | bigint, number>;
  /** Text that a model was sent before it was seen here: the session file's history, already tokenized. */
  history: Set<number | bigint>;
}

export function newScopeMemory(): ScopeMemory {
  return { sent: new Map(), history: new Set() };
}

export class PiiBlockedError extends Error {
  constructor(what: string) {
    super(`PII mode blocked this request: ${what} Remove it, or choose "Send and warn" in Settings → Privacy.`);
    this.name = "PiiBlockedError";
  }
}

const EXPLANATION_TOOLS =
  "\n\n**Hidden values:** text shaped like `<EMAIL_xx_3>` or `<PERSON_xx_12>` is a token that stands for a real value hidden from you; the same token always means the same value, and you can't see or guess what is behind it. " +
  "Write tokens in your replies and tool calls exactly as given, as if they were the values (Rye puts the real ones in before a tool runs and before the user reads your reply), and do any filtering, sorting or arithmetic that needs the value itself inside SQL.";
const EXPLANATION_PLAIN =
  "\n\nText shaped like `<EMAIL_xx_3>` is a token that stands for a hidden value. Keep such tokens exactly as written.";
/** Added when emails are masked in parts: what the parts are, and that one can be used alone. */
const EXPLANATION_EMAIL_PARTS =
  " An email address is written in parts, `<EMAILPART_xx_4>.<EMAILPART_xx_5>@<DOMAIN_xx_6>` (a public provider such as gmail.com is shown as it is): each part is a value of its own, so `<EMAILPART_xx_4>` is the text before the first dot, which you can use alone, for example to look for a first name.";

/**
 * What a piece of text was masked with, for the reply's counts: one entry per value, keyed by what
 * stands for it in the text (an email in parts counts once, as an email).
 */
export type Masked = { key: string; type: string };
type Leaf = { text: string; tokens: Masked[] };

/** The start of an email address, up to where the text was cut: "someone@" and whatever of the domain is left. */
const CUT_EMAIL_RE = /[A-Za-z0-9][A-Za-z0-9._%+-]{0,63}@[A-Za-z0-9.-]*$/;

const hashText = (text: string) => Bun.hash(text);

function isPlainObject(value: unknown): value is Record<string, unknown> {
  return typeof value === "object" && value !== null && !Array.isArray(value);
}

export class PiiScope {
  private turn = { tokens: new Map<string, string>(), late: 0, invented: new Set<string>(), warnings: new Set<string>(), local: false, used: false };
  private readonly detectConfig: DetectConfig;

  constructor(
    /** The chat's session id; null for a one-off call with a vault of its own. */
    readonly sessionId: string | null,
    readonly vault: ChatVault,
    readonly config: ScopeConfig,
    private readonly memory: ScopeMemory = newScopeMemory(),
  ) {
    this.detectConfig = { types: config.types, dates: config.dates, custom: config.custom };
  }

  // -------------------------------------------------------------------------
  // Text
  // -------------------------------------------------------------------------

  private typeOn(type: string): boolean {
    const key = TYPE_SWITCH[type];
    if (key) return this.config.types.has(key);
    if (type === "BIRTHDATE") return this.config.dates !== "off";
    if (type === "DATE") return this.config.dates === "all";
    return true;
  }

  /** Whether running on this model means masking: hosted models always, local ones only when the user asked. */
  masks(model: { provider: string }): boolean {
    return model.provider !== "ollama" || this.config.maskLocalModels;
  }

  /**
   * A value Rye knows to be personal data from where it came from (a classified column): given a
   * token now and matched everywhere from now on. Returns false for values not worth a token.
   */
  registerKnown(type: string, value: string, source: ValueSource = "column"): boolean {
    if (!this.typeOn(type)) return false;
    const v = value.trim();
    if (!worthMasking(v)) return false;
    this.vault.entryFor(type, v, source);
    return true;
  }

  /** Writes newly issued tokens to the vault. Called after each batch of work; cheap when nothing is new. */
  flush(): void {
    this.vault.flush();
  }

  /**
   * Values that something upstream shortened, found at the "…" that marks the cut (a table cell
   * clipped at 120 characters, a snippet): the start of an email, or the start of a known value.
   * A piece of a value is still part of the value, and no pattern recognises it once it is cut.
   */
  private cutValues(text: string): Array<Span & { entry?: VaultEntry }> {
    const out: Array<Span & { entry?: VaultEntry }> = [];
    for (let end = text.indexOf("…"); end !== -1; end = text.indexOf("…", end + 1)) {
      if (end < 4) continue;
      const known = this.vault.findCut(text, end);
      if (known && this.typeOn(known.entry.type)) {
        // `local`: a piece of a value, so an address cut short stays one token (see `tokenizeDetailed`).
        out.push({ start: known.start, end, type: known.entry.type, value: text.slice(known.start, end), entry: known.entry, local: true });
        continue;
      }
      if (!this.config.types.has("email")) continue;
      const email = CUT_EMAIL_RE.exec(text.slice(Math.max(0, end - 100), end));
      if (email) out.push({ start: end - email[0].length, end, type: "EMAIL", value: email[0], local: true });
    }
    return out;
  }

  private tokenizeDetailed(text: string): Leaf {
    if (text.length < 2) return { text, tokens: [] };
    // Token-shaped text already there: the chat's own tokens stay as they are (tokenized history comes
    // back through here every turn), and a number the chat hasn't issued is set aside so it never is.
    const shielded: Array<[number, number]> = [];
    if (text.indexOf("_") !== -1) {
      for (const m of scanTokens(text, true).matches) {
        const ours = m.prefix === this.vault.prefix;
        if (!ours && !m.bracketed) continue;
        shielded.push([m.start, m.end]);
        if (ours && m.bracketed && !this.vault.get(m.n)) this.vault.reserve(m.type, m.n);
      }
    }
    const known = this.vault.findKnown(text).filter((s) => this.typeOn(s.type));
    const found: Array<Span & { entry?: VaultEntry }> = [...known, ...detect(text, this.detectConfig), ...this.cutValues(text)];
    if (found.length === 0) return { text, tokens: [] };
    const spans = resolveSpans(found).filter((s) => !shielded.some(([a, b]) => s.start < b && s.end > a));
    if (spans.length === 0) return { text, tokens: [] };
    let out = "";
    let at = 0;
    const tokens: Masked[] = [];
    for (const s of spans as Array<Span & { entry?: VaultEntry }>) {
      out += text.slice(at, s.start);
      at = s.end;
      // A cut-off address (`local`) stays one token: what is left of it can't be split reliably.
      if (s.type === "EMAIL" && !s.local && this.config.emailForm === "parts" && s.value.includes("@")) {
        const written = this.emailInParts(s.value);
        out += written;
        tokens.push({ key: written, type: "EMAIL" });
        continue;
      }
      const entry = s.entry ?? this.vault.entryFor(s.type, s.value, "pattern", !s.local);
      out += entry.token;
      tokens.push({ key: entry.token, type: entry.type });
    }
    return { text: out + text.slice(at), tokens };
  }

  /**
   * An email address as its parts' tokens, separators and @ kept as written. Each part is a value
   * of its own, issued exactly as written (so the address comes back exactly), and found only as
   * part of an address: "jane" from an address is not looked for in other text.
   */
  private emailInParts(email: string): string {
    let out = "";
    for (const piece of emailPieces(email)) {
      if (piece.kind === "literal") out += piece.text;
      else out += this.vault.entryFor(piece.kind === "part" ? "EMAILPART" : "DOMAIN", piece.text, "pattern", false).token;
    }
    return out;
  }

  /** `text` with its personal data replaced by this chat's tokens. */
  tokenize(text: string): string {
    const out = this.tokenizeDetailed(text).text;
    this.flush();
    return out;
  }

  /** Every string inside a JSON-like value, tokenized. Keys are left alone. */
  tokenizeDeep<T>(value: T): T {
    return this.mapStrings(value, (s) => this.tokenizeDetailed(s).text);
  }

  private mapStrings<T>(value: T, fn: (s: string) => string): T {
    if (typeof value === "string") return fn(value) as unknown as T;
    if (Array.isArray(value)) {
      let changed = false;
      const out = value.map((v) => {
        const mapped = this.mapStrings(v, fn);
        if (mapped !== v) changed = true;
        return mapped;
      });
      return (changed ? out : value) as unknown as T;
    }
    if (isPlainObject(value)) {
      let changed = false;
      const out: Record<string, unknown> = {};
      for (const [k, v] of Object.entries(value)) {
        const mapped = this.mapStrings(v, fn);
        if (mapped !== v) changed = true;
        out[k] = mapped;
      }
      return (changed ? out : value) as unknown as T;
    }
    return value;
  }

  private readonly lookup: TokenLookup = (m: TokenMatch) => {
    if (m.prefix !== this.vault.prefix) return "foreign";
    const entry = this.vault.get(m.n);
    if (entry && entry.type === m.type) return entry.value === null ? "foreign" : { value: entry.value };
    // This chat's prefix, but nothing behind it. Only a token-like thing counts as invented: a bare
    // identifier that happens to fit ("line_k7_1") is just text.
    return m.bracketed || this.config.knownTypes.has(m.type) ? "invented" : "foreign";
  };

  private readonly noteInvented = (written: string): void => {
    this.turn.invented.add(written);
  };

  /** `text` with this chat's tokens swapped back for their values. `count`: tokens it never issued are noted on the reply. */
  restore(text: string, count = false): string {
    if (text.indexOf("_") === -1) return text;
    return restoreText(text, this.lookup, count ? this.noteInvented : undefined);
  }

  /** Every string inside a JSON-like value, restored (tool-call arguments: value by value, so quoting can't go wrong). */
  restoreDeep<T>(value: T, count = false): T {
    return this.mapStrings(value, (s) => this.restore(s, count));
  }

  /**
   * A tool's arguments as the tool should get them: this chat's tokens swapped back for a tool that runs here
   * (`local`), value by value, with a value put inside a quoted SQL string escaped for it; untouched for any
   * other policy. Restoring restored arguments changes nothing, so this is safe to apply twice (the guard does it
   * as the model's reply arrives, `executeTool` again before the tool runs).
   */
  argsForTool<T>(toolName: string, args: T, count = false): T {
    if (this.config.toolPolicy(toolName) !== "local") return args;
    const onInvented = count ? this.noteInvented : undefined;
    return this.mapStrings(args, (s) => {
      if (s.indexOf("_") === -1) return s;
      return looksLikeSql(s) ? restoreSqlText(s, this.lookup, onInvented) : restoreText(s, this.lookup, onInvented);
    });
  }

  /**
   * Text that came from another chat (the investigation log holds every chat's calls as their models saw them),
   * with that chat's tokens put into this chat's: each token is looked up in the vault of the chat it came from
   * (`resolve`, which decrypts it there) and its value given this chat's token for it. No value is ever written
   * into the text, only tokens. A token whose value can't be found (a deleted chat, a number no longer in its
   * vault, a prefix two chats share) is left as written and added to `unknown`. `source`: the prefix of the chat
   * the text came from, when known, so its tokens are translated even when they happen to look like this chat's.
   */
  translateForeign(
    text: string,
    resolve: (prefix: string, n: number) => VaultEntry | null,
    opts: { source?: string | null; unknown?: Set<string> } = {},
  ): string {
    if (text.indexOf("_") === -1) return text;
    const ours = this.vault.prefix;
    const { matches } = scanTokens(text, true);
    if (matches.length === 0) return text;
    let out = "";
    let at = 0;
    for (const m of matches) {
      // This chat's own tokens stay, unless the text is known to come from a chat whose prefix is the same.
      if (m.prefix === ours && opts.source !== ours) continue;
      const entry = resolve(m.prefix, m.n);
      const written = text.slice(m.start, m.end);
      if (!entry || entry.value === null || entry.type !== m.type) {
        opts.unknown?.add(written);
        continue;
      }
      const mine = this.vault.entryFor(entry.type, entry.value, entry.source === "reserved" ? "known" : entry.source, entry.matchable);
      out += text.slice(at, m.start) + mine.token;
      at = m.end;
    }
    return at === 0 ? text : out + text.slice(at);
  }

  /** Every string inside a JSON-like value, translated (`translateForeign`). */
  translateForeignDeep<T>(value: T, resolve: (prefix: string, n: number) => VaultEntry | null, opts: { source?: string | null; unknown?: Set<string> } = {}): T {
    return this.mapStrings(value, (s) => this.translateForeign(s, resolve, opts));
  }

  /** Whether any string inside `value` holds one of this chat's tokens. */
  holdsTokens(value: unknown): boolean {
    let found = false;
    this.mapStrings(value, (s) => {
      if (!found && s.indexOf("_") !== -1 && scanTokens(s, true).matches.some((m) => m.prefix === this.vault.prefix && this.vault.get(m.n)?.value != null)) found = true;
      return s;
    });
    return found;
  }

  // -------------------------------------------------------------------------
  // Messages
  // -------------------------------------------------------------------------

  /** One piece of outgoing text, with the bookkeeping for the reply's counts. */
  private sendLeaf(text: string): string {
    const leaf = this.tokenizeDetailed(text);
    const key = hashText(text);
    const before = this.memory.sent.get(key);
    if (before === undefined) {
      // Text a model already had (history from the session file): whatever is found in it now was caught late.
      if (this.memory.history.has(key)) this.turn.late += leaf.tokens.length;
      // New text this turn: its values are what "masked" counts.
      else for (const e of leaf.tokens) this.turn.tokens.set(e.key, e.type);
    } else if (leaf.tokens.length > before) {
      // Sent before with less masked: the rest was caught late.
      this.turn.late += leaf.tokens.length - before;
    }
    this.memory.sent.set(key, leaf.tokens.length);
    // Its tokenized form comes back next turn from the session file.
    if (leaf.text !== text) this.memory.history.add(hashText(leaf.text));
    return leaf.text;
  }

  private mapMessage(message: Message, text: (s: string) => string, args: (a: ToolCall["arguments"], name: string) => ToolCall["arguments"], onOpaque?: (kind: string) => void): Message {
    if (message.role === "user") {
      if (typeof message.content === "string") {
        const mapped = text(message.content);
        return mapped === message.content ? message : { ...message, content: mapped };
      }
      let changed = false;
      const content = message.content.map((b) => {
        if (b.type === "text") {
          const mapped = text(b.text);
          if (mapped === b.text) return b;
          changed = true;
          return { ...b, text: mapped };
        }
        onOpaque?.(b.type === "image" ? "an image" : "an attachment Rye can't read as text");
        return b;
      });
      return changed ? { ...message, content } : message;
    }
    if (message.role === "assistant") {
      let changed = false;
      const content = message.content.map((b) => {
        if (b.type === "text") {
          const mapped = text(b.text);
          if (mapped === b.text) return b;
          changed = true;
          return { ...b, text: mapped };
        }
        if (b.type === "toolCall") {
          const mapped = args(b.arguments, b.name);
          if (mapped === b.arguments) return b;
          changed = true;
          return { ...b, arguments: mapped };
        }
        // Thinking is the model's own, signed by its provider: it holds nothing the model wasn't sent.
        return b;
      });
      return changed ? { ...message, content } : message;
    }
    if (message.role === "toolResult") {
      let changed = false;
      const content = message.content.map((b) => {
        if (b.type === "text") {
          const mapped = text(b.text);
          if (mapped === b.text) return b;
          changed = true;
          return { ...b, text: mapped };
        }
        onOpaque?.(b.type === "image" ? "an image" : "an attachment Rye can't read as text");
        return b;
      });
      return changed ? { ...message, content } : message;
    }
    return message;
  }

  /** Messages as a hosted model may see them. For storing the session; `guard` is what sends. */
  tokenizeMessages(messages: Message[]): Message[] {
    const out = messages.map((m) => this.mapMessage(m, (s) => this.tokenizeDetailed(s).text, (a) => this.tokenizeDeep(a)));
    this.flush();
    return out;
  }

  /**
   * `tokenizeMessages`, and what it masked: one entry per value found in clear text (an email in parts
   * counts once, as an email). For PII mode's scan of chats from before it (pii/migrate.ts).
   */
  tokenizeMessagesFound(messages: Message[]): { messages: Message[]; found: Masked[] } {
    const found: Masked[] = [];
    const text = (s: string) => {
      const leaf = this.tokenizeDetailed(s);
      for (const t of leaf.tokens) found.push(t);
      return leaf.text;
    };
    const out = messages.map((m) => this.mapMessage(m, text, (a) => this.mapStrings(a, text)));
    this.flush();
    return { messages: out, found };
  }

  /** `tokenizeDeep`, and what it masked (as `tokenizeMessagesFound`). */
  tokenizeDeepFound<T>(value: T): { value: T; found: Masked[] } {
    const found: Masked[] = [];
    const out = this.mapStrings(value, (s) => {
      const leaf = this.tokenizeDetailed(s);
      for (const t of leaf.tokens) found.push(t);
      return leaf.text;
    });
    this.flush();
    return { value: out, found };
  }

  /** Messages with their tokens swapped back: a chat leaving PII mode, or a local model that isn't masked. */
  restoreMessages(messages: Message[]): Message[] {
    return messages.map((m) => this.mapMessage(m, (s) => this.restore(s), (a) => this.restoreDeep(a)));
  }

  /** History as loaded from an already-tokenized session file: anything found in it from now on was caught late. */
  adoptHistory(messages: Message[]): void {
    for (const m of messages) {
      this.mapMessage(
        m,
        (s) => {
          const key = hashText(s);
          if (!this.memory.sent.has(key)) this.memory.history.add(key);
          return s;
        },
        (a) => a,
      );
    }
  }

  private toolsWithMaskedDescriptions(tools: Tool[] | undefined): Tool[] | undefined {
    if (!tools) return tools;
    // Descriptions are text like any other; names and the shape of the parameters are left alone.
    const describe = (node: unknown): unknown => {
      if (Array.isArray(node)) return node.map(describe);
      if (!isPlainObject(node)) return node;
      const out: Record<string, unknown> = {};
      for (const [k, v] of Object.entries(node)) out[k] = k === "description" && typeof v === "string" ? this.tokenizeDetailed(v).text : describe(v);
      return out;
    };
    return tools.map((t) => {
      const description = typeof t.description === "string" ? this.tokenizeDetailed(t.description).text : t.description;
      const parameters = describe(t.parameters) as Tool["parameters"];
      return description === t.description && JSON.stringify(parameters) === JSON.stringify(t.parameters) ? t : { ...t, description, parameters };
    });
  }

  /**
   * The request a hosted model gets: everything tokenized, plus the two sentences that explain
   * tokens. Throws `PiiBlockedError` when something can't be checked and strictness is `block`.
   */
  guard(context: Context): Context {
    this.turn.used = true;
    const opaque = (kind: string) => {
      if (this.config.strictness === "block") throw new PiiBlockedError(`${kind} can't be checked for personal data.`);
      this.turn.warnings.add(`${kind[0].toUpperCase()}${kind.slice(1)} was sent without being checked for personal data.`);
    };
    const messages = context.messages.map((m) => this.mapMessage(m, (s) => this.sendLeaf(s), (a) => this.mapStrings(a, (s) => this.sendLeaf(s)), opaque));
    const tools = this.toolsWithMaskedDescriptions(context.tools);
    const explanation =
      context.tools && context.tools.length > 0
        ? EXPLANATION_TOOLS + (this.config.emailForm === "parts" && this.config.types.has("email") ? EXPLANATION_EMAIL_PARTS : "")
        : EXPLANATION_PLAIN;
    const systemPrompt = `${context.systemPrompt ? this.sendLeaf(context.systemPrompt) : ""}${explanation}`.trimStart();
    this.flush();
    return { ...context, systemPrompt, messages, ...(tools ? { tools } : {}) };
  }

  /** The request a local model gets when local models aren't masked: tokens from earlier hosted turns swapped back. */
  unmasked(context: Context): Context {
    this.turn.used = true;
    this.turn.local = true;
    return {
      ...context,
      ...(context.systemPrompt !== undefined ? { systemPrompt: this.restore(context.systemPrompt) } : {}),
      messages: this.restoreMessages(context.messages),
    };
  }

  // -------------------------------------------------------------------------
  // What the model wrote
  // -------------------------------------------------------------------------

  /** A tool call as the tool should get it: real values for a tool that runs here, tokens for one that doesn't. */
  private restoreToolCall(call: ToolCall): ToolCall {
    if (this.config.toolPolicy(call.name) !== "local") {
      // Still look, so a token the chat never issued is noted.
      this.restoreDeep(call.arguments, true);
      return call;
    }
    const args = this.argsForTool(call.name, call.arguments, true);
    return args === call.arguments ? call : { ...call, arguments: args };
  }

  /** A whole reply with its tokens swapped back. `count` false for a reply still being written. */
  restoreMessage(message: AssistantMessage, count = true): AssistantMessage {
    let changed = false;
    const content = message.content.map((b) => {
      if (b.type === "text") {
        const text = this.restore(b.text, count);
        if (text === b.text) return b;
        changed = true;
        return { ...b, text };
      }
      if (b.type === "toolCall") {
        const call = count ? this.restoreToolCall(b) : this.config.toolPolicy(b.name) === "local" ? { ...b, arguments: this.argsForTool(b.name, b.arguments) } : b;
        if (call !== b) changed = true;
        return call;
      }
      return b;
    });
    const errorMessage = message.errorMessage ? this.restore(message.errorMessage) : message.errorMessage;
    return changed || errorMessage !== message.errorMessage ? { ...message, content, ...(errorMessage !== undefined ? { errorMessage } : {}) } : message;
  }

  /**
   * The model's stream with its tokens swapped back as it arrives. Text is held back only while
   * its end could still be part of a token; everything else passes through in order.
   */
  wrapStream(inner: AssistantMessageEventStream): AssistantMessageEventStream {
    const out = createAssistantMessageEventStream();
    const restorers = new Map<number, StreamRestorer>();
    const restorer = (index: number): StreamRestorer => {
      let r = restorers.get(index);
      if (!r) restorers.set(index, (r = new StreamRestorer(this.lookup, this.noteInvented)));
      return r;
    };
    // Harnesses put events of their own on the stream (the Claude harness's tool events), so events are read loosely.
    type AnyEvent = { type: string; partial?: AssistantMessage } & Record<string, unknown>;
    const push = (ev: AnyEvent) => out.push(ev as unknown as AssistantMessageEvent);
    const withPartial = (ev: AnyEvent): AnyEvent => {
      if (!ev.partial) return ev;
      const partial = ev.partial;
      let restored: AssistantMessage | undefined;
      const copy = { ...ev };
      // Restored only if someone reads it: most consumers never do, and a long reply has many events.
      Object.defineProperty(copy, "partial", { enumerable: true, get: () => (restored ??= this.restoreMessage(partial, false)) });
      return copy;
    };
    /** Lets out the held-back end of every text block. */
    const release = (partial?: AssistantMessage) => {
      for (const [index, r] of restorers) {
        const tail = r.flush();
        if (tail) push(withPartial({ type: "text_delta", contentIndex: index, delta: tail, ...(partial ? { partial } : {}) }));
      }
    };
    void (async () => {
      let ended = false;
      try {
        for await (const raw of inner) {
          const ev = raw as unknown as AnyEvent;
          if (ev.type === "text_delta") {
            const delta = restorer(ev.contentIndex as number).push(ev.delta as string);
            if (delta) push(withPartial({ ...ev, delta }));
          } else if (ev.type === "text_end") {
            release(ev.partial);
            push(withPartial({ ...ev, content: this.restore(ev.content as string) }));
          } else if (ev.type === "toolcall_end") {
            release(ev.partial);
            push(withPartial({ ...ev, toolCall: this.restoreToolCall(ev.toolCall as ToolCall) }));
          } else if (ev.type === "done") {
            release(ev.message as AssistantMessage);
            ended = true;
            push({ ...ev, message: this.restoreMessage(ev.message as AssistantMessage) });
          } else if (ev.type === "error") {
            release(ev.error as AssistantMessage);
            ended = true;
            push({ ...ev, error: this.restoreMessage(ev.error as AssistantMessage) });
          } else if (ev.type === "harness_tool_start" || ev.type === "harness_tool_result") {
            // Tools the Claude harness ran itself, on the model's tokenized text: shown to the user with the values.
            release();
            push(this.restoreDeep(ev));
          } else {
            if (ev.type !== "text_start" && ev.type !== "thinking_delta" && ev.type !== "toolcall_delta") release(ev.partial);
            push(withPartial(ev));
          }
        }
        if (ended) out.end();
        else {
          // A stream that closed without `done` or `error`: its result, as the caller would have waited for it.
          const result = await inner.result();
          out.end(this.restoreMessage(result));
        }
      } catch (err) {
        const message = err instanceof Error ? err.message : String(err);
        const failed = {
          role: "assistant",
          content: [],
          api: "unknown",
          provider: "unknown",
          model: "unknown",
          usage: { input: 0, output: 0, cacheRead: 0, cacheWrite: 0, totalTokens: 0, cost: { input: 0, output: 0, cacheRead: 0, cacheWrite: 0, total: 0 } },
          stopReason: "error",
          errorMessage: message,
          timestamp: Date.now(),
        } as unknown as AssistantMessage;
        out.push({ type: "error", reason: "error", error: failed } as AssistantMessageEvent);
        out.end(failed);
      } finally {
        this.flush();
      }
    })();
    return out;
  }

  // -------------------------------------------------------------------------
  // The reply's counts
  // -------------------------------------------------------------------------

  /** A note for the reply: something was sent unchecked, or could not be done as usual. */
  warn(message: string): void {
    this.turn.warnings.add(message);
  }

  /** What PII mode did since the last call; null when this scope sent nothing. */
  takeStats(): PiiTurnStats | null {
    const t = this.turn;
    this.turn = { tokens: new Map(), late: 0, invented: new Set(), warnings: new Set(), local: false, used: false };
    if (!t.used) return null;
    const stats = emptyPiiStats();
    for (const type of t.tokens.values()) stats.masked[type] = (stats.masked[type] ?? 0) + 1;
    stats.lateCatches = t.late;
    stats.invented = [...t.invented];
    stats.warnings = [...t.warnings];
    if (t.local) stats.local = true;
    return stats;
  }
}
