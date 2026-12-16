/**
 * PII mode (docs/design/pii-mode.md): the settings, the per-reply counts and the names the server
 * and the web app both use. No behaviour lives here except what both sides must agree on: the
 * default tool policies, how a token type reads to a person, and how two counts add up.
 */

/** The kinds of value Rye knows how to find. Each can be turned off in Settings → Privacy. */
export const PII_TYPES = ["email", "phone", "card", "iban", "ssn", "ip", "person", "address"] as const;
export type PiiTypeKey = (typeof PII_TYPES)[number];

/**
 * What each kind is, and how it is found: `pattern` kinds are recognised anywhere in text and
 * checked (a card by its Luhn digit, an IBAN by mod 97); `column` kinds only come from database
 * columns classified as holding them, since nothing in phase 1 reads names out of free text.
 */
export const PII_TYPE_INFO: Record<PiiTypeKey, { label: string; found: "pattern" | "column"; hint: string }> = {
  email: { label: "Email addresses", found: "pattern", hint: "Anywhere in text" },
  phone: { label: "Phone numbers", found: "pattern", hint: "Written with a + country code, or as a US number with separators" },
  card: { label: "Card numbers", found: "pattern", hint: "13 to 19 digits that pass the card checksum" },
  iban: { label: "IBANs", found: "pattern", hint: "Checked by the IBAN checksum" },
  ssn: { label: "US Social Security numbers", found: "pattern", hint: "Written 123-45-6789, in the ranges that are issued" },
  ip: { label: "IP addresses", found: "pattern", hint: "IPv4 and IPv6, except loopback" },
  person: { label: "Names", found: "column", hint: "From database columns that hold names; not from free text" },
  address: { label: "Postal addresses", found: "column", hint: "From database columns that hold addresses; not from free text" },
};

/**
 * How an email address is masked. `parts`: each piece of the name before the @ is a token of its
 * own and the domain another (a public provider's, like gmail.com, is left as it is), so
 * `jane.doe@acme.com` is sent as `<EMAILPART_k7_4>.<EMAILPART_k7_5>@<DOMAIN_k7_6>` and the model can
 * use `<EMAILPART_k7_4>` alone (to look for a first name, say). `whole`: one token for the address.
 */
export type PiiEmailForm = "parts" | "whole";
export const PII_EMAIL_FORMS: readonly PiiEmailForm[] = ["parts", "whole"];

/** Dates: left alone, birth dates only (columns classified as one), or every date with its year kept. */
export type PiiDateMode = "off" | "birth" | "all";
export const PII_DATE_MODES: readonly PiiDateMode[] = ["off", "birth", "all"];

/**
 * What a tool's arguments get: `local` the real values (the tool runs on this machine), `outbound`
 * the tokens (the tool sends them somewhere else), `none` whatever the model wrote, untouched.
 */
export type PiiToolPolicy = "local" | "outbound" | "none";
export const PII_TOOL_POLICIES: readonly PiiToolPolicy[] = ["local", "outbound", "none"];

/** When something can't be masked safely: refuse the request, or send it and say so on the reply. */
export type PiiStrictness = "block" | "warn";

/** What a database column holds, as far as masking goes. `none`: not personal data. */
export const PII_COLUMN_CLASSES = ["none", "email", "phone", "person", "address", "ssn", "birthdate", "ip", "card", "iban", "other"] as const;
export type PiiColumnClass = (typeof PII_COLUMN_CLASSES)[number];
export const PII_COLUMN_LABELS: Record<PiiColumnClass, string> = {
  none: "Not personal data",
  email: "Email",
  phone: "Phone",
  person: "Name",
  address: "Address",
  ssn: "SSN",
  birthdate: "Birth date",
  ip: "IP address",
  card: "Card number",
  iban: "IBAN",
  other: "Other personal data",
};

export interface PiiCustomPattern {
  /** What it finds ("Customer id"); its letters name the token (`<CUSTOMERID_k7_3>`). */
  name: string;
  /** A JavaScript regular expression, without slashes. */
  pattern: string;
  /** Match without regard to case. */
  ignoreCase?: boolean;
}

export interface PiiSettings {
  /**
   * Environment key ("default" for the base config) → whether its chats start in PII mode (a chat's own switch wins).
   * An environment with no entry is on: PII mode is on by default, and turning it off is stored as `false`. Read it
   * with `piiEnvDefaultOn`.
   */
  defaults: Record<string, boolean>;
  types: Record<PiiTypeKey, boolean>;
  emailForm: PiiEmailForm;
  dates: PiiDateMode;
  /** Environment key → the user's own patterns there. */
  patterns: Record<string, PiiCustomPattern[]>;
  /** Connection → "database.table.column" (lower case) → what the user says that column holds. */
  columns: Record<string, Record<string, PiiColumnClass>>;
  tools: {
    /** Tool group id → policy, where it differs from the default. */
    groups: Record<string, PiiToolPolicy>;
    /** MCP server name → policy, where it differs from `outbound`. */
    mcp: Record<string, PiiToolPolicy>;
  };
  strictness: PiiStrictness;
  /** Mask for local (Ollama) models too. Off: a run that never leaves the machine sees real values. */
  maskLocalModels: boolean;
}

/** Whether chats in this environment ("default" for the base config) start in PII mode: on unless turned off. */
export function piiEnvDefaultOn(defaults: Record<string, boolean>, envKey: string): boolean {
  return defaults[envKey] !== false;
}

export const DEFAULT_PII_SETTINGS: PiiSettings = {
  defaults: {},
  types: { email: true, phone: true, card: true, iban: true, ssn: true, ip: true, person: true, address: true },
  emailForm: "parts",
  dates: "off",
  patterns: {},
  columns: {},
  tools: { groups: {}, mcp: {} },
  strictness: "block",
  maskLocalModels: false,
};

/**
 * The policy of each built-in tool group (design §6). Tools that reach outside this machine get
 * tokens: AWS, Jira, and a code session, whose task goes to a coding agent Rye can't filter. The
 * investigation log is `none`: it holds this chat's earlier calls as the model saw them, tokens and
 * all, so a search for a token must stay a search for that token. Everything else runs here.
 */
export const PII_GROUP_POLICY: Readonly<Record<string, PiiToolPolicy>> = {
  aws: "outbound",
  jira: "outbound",
  code: "outbound",
  history: "none",
};

export const MCP_GROUP_PREFIX = "mcp:";

/** A group's policy before the user changes it: MCP servers are `outbound`, unlisted groups `local`. */
export function defaultToolPolicy(groupId: string): PiiToolPolicy {
  if (groupId.startsWith(MCP_GROUP_PREFIX)) return "outbound";
  return PII_GROUP_POLICY[groupId] ?? "local";
}

/** A group's policy with the user's settings applied. */
export function toolPolicyOf(settings: Pick<PiiSettings, "tools">, groupId: string): PiiToolPolicy {
  if (groupId.startsWith(MCP_GROUP_PREFIX)) return settings.tools.mcp[groupId.slice(MCP_GROUP_PREFIX.length)] ?? "outbound";
  return settings.tools.groups[groupId] ?? defaultToolPolicy(groupId);
}

export const PII_POLICY_LABELS: Record<PiiToolPolicy, { label: string; hint: string }> = {
  local: { label: "Real values", hint: "Runs on this machine, so it is given the real values." },
  outbound: { label: "Tokens", hint: "Reaches outside this machine, so it is given the tokens, never the values." },
  none: { label: "Unchanged", hint: "Its arguments are passed as the model wrote them." },
};

/** What PII mode did for one reply (SSE event `pii`; kept in the reply's `meta.pii`). */
export interface PiiTurnStats {
  /** Token type ("EMAIL", "PERSON") → how many different values of it were masked in what was sent. */
  masked: Record<string, number>;
  /** Values found in text that had already been sent: masked from now on, but the model saw them once. */
  lateCatches: number;
  /** Tokens the model wrote that Rye never issued; left as written. */
  invented: string[];
  /** Things sent without being checked, under "send and warn". */
  warnings: string[];
  /** Set when the run was on a local model and nothing was masked. */
  local?: boolean;
}

export function emptyPiiStats(): PiiTurnStats {
  return { masked: {}, lateCatches: 0, invented: [], warnings: [] };
}

/** Two counts as one: a reply written over several runs (a question answered, Continue) adds them up. */
export function mergePiiStats(a: PiiTurnStats | undefined, b: PiiTurnStats): PiiTurnStats {
  if (!a) return b;
  const masked: Record<string, number> = { ...a.masked };
  for (const [type, n] of Object.entries(b.masked)) masked[type] = (masked[type] ?? 0) + n;
  return {
    masked,
    lateCatches: a.lateCatches + b.lateCatches,
    invented: [...new Set([...a.invented, ...b.invented])],
    warnings: [...new Set([...a.warnings, ...b.warnings])],
    ...(a.local || b.local ? { local: true } : {}),
  };
}

export function piiMaskedTotal(stats: PiiTurnStats): number {
  return Object.values(stats.masked).reduce((sum, n) => sum + n, 0);
}

/** How a token type reads in a sentence: "8 email, 3 name, 1 phone". */
const TYPE_NOUNS: Record<string, string> = {
  EMAIL: "email",
  EMAILPART: "email part",
  DOMAIN: "email domain",
  PHONE: "phone",
  CARD: "card",
  IBAN: "IBAN",
  SSN: "SSN",
  IP: "IP address",
  PERSON: "name",
  ADDRESS: "address",
  BIRTHDATE: "birth date",
  DATE: "date",
  PII: "other",
};

export function piiTypeNoun(type: string): string {
  return TYPE_NOUNS[type] ?? type.toLowerCase();
}

/** "12 values masked (8 email, 3 name, 1 phone)"; "" when nothing was. */
export function piiMaskedLine(stats: PiiTurnStats): string {
  const total = piiMaskedTotal(stats);
  if (total === 0) return "";
  const parts = Object.entries(stats.masked)
    .filter(([, n]) => n > 0)
    .sort((a, b) => b[1] - a[1] || a[0].localeCompare(b[0]))
    .map(([type, n]) => `${n} ${piiTypeNoun(type)}`);
  return `${total} ${total === 1 ? "value" : "values"} masked (${parts.join(", ")})`;
}

/** One chat's switch, as `GET /pii/chat/:sessionId` answers. */
export interface PiiChatState {
  enabled: boolean;
  /** Where that comes from: the chat's own switch, or its environment's default. */
  source: "chat" | "environment";
}

/** A classified database column, as Settings → Privacy lists it. */
export interface PiiColumnInfo {
  connection: string;
  database: string;
  table: string;
  column: string;
  /** What Rye worked out. */
  detected: PiiColumnClass;
  /** Why: the column's name, or what its values look like. */
  reason: "name" | "values";
  /** What the user set instead, when they did. */
  override?: PiiColumnClass;
}

// ---------------------------------------------------------------------------
// Chats from before PII mode: scan and protect (POST /pii/scan, POST/GET /pii/protect)
// ---------------------------------------------------------------------------

/** Why a chat was left out: not in PII mode now, a code session (never in PII mode), or Rye working in it at the time. */
export type PiiChatSkipReason = "off" | "code" | "running";

/** A chat, as these reports name it: its id (null for a conversation that isn't in the chat list) and title. Never a value. */
export interface PiiChatRef {
  chatId: string | null;
  title: string;
}

/** A chat in PII mode whose stored history or logged tool calls hold values in clear text. */
export interface PiiScanChat extends PiiChatRef {
  /** Different values found in clear text, by token type ("EMAIL", "PHONE"). */
  types: Record<string, number>;
  /** Their total. */
  values: number;
  /** Whether its session file (the history the model is sent) holds any. */
  inHistory: boolean;
  /** Its tool calls in the investigation log that hold any. */
  events: number;
}

export interface PiiScanReport {
  scannedAt: number;
  /** Chats to protect, most recent first. */
  chats: PiiScanChat[];
  totals: { chats: number; events: number; values: number; types: Record<string, number> };
  /** Chats in PII mode with nothing in clear text. */
  clean: number;
  skipped: Array<PiiChatRef & { reason: PiiChatSkipReason }>;
}

export interface PiiProtectStatus {
  state: "idle" | "running" | "done";
  startedAt: number | null;
  finishedAt: number | null;
  /** Chats it set out to protect, and how many it has been through. */
  total: number;
  done: number;
  /** The chat it is on. */
  current: PiiChatRef | null;
  protected: Array<PiiChatRef & { values: number; events: number }>;
  skipped: Array<PiiChatRef & { reason: PiiChatSkipReason }>;
  /** Left as they were, with why in words. */
  failed: Array<PiiChatRef & { reason: string }>;
}
