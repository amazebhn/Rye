/**
 * PII mode: its settings (Settings → Privacy, and the policy column of Settings → Tools).
 *
 * Kept in `pii-settings.json` in the data dir, like the other settings the UI edits. The file is
 * written only when the user changes something; a Rye that never opens the page has no such file
 * and reads the defaults: PII mode on everywhere, every built-in type on, dates left alone, the
 * design's tool policies, strictness "block", local models not masked.
 */

import { existsSync, mkdirSync, readFileSync, statSync, writeFileSync } from "node:fs";
import { dirname } from "node:path";
import {
  DEFAULT_PII_SETTINGS,
  PII_COLUMN_CLASSES,
  PII_DATE_MODES,
  PII_EMAIL_FORMS,
  PII_TOOL_POLICIES,
  PII_TYPES,
  type PiiColumnClass,
  type PiiCustomPattern,
  type PiiEmailForm,
  type PiiSettings,
  type PiiToolPolicy,
  type PiiTypeKey,
  piiEnvDefaultOn,
} from "@rye/shared";
import { customPatternProblem, customTypeName } from "./detectors.js";

/** Token types Rye issues itself; a custom pattern can't take one of these names. */
export const BUILTIN_TOKEN_TYPES: ReadonlySet<string> = new Set(["EMAIL", "EMAILPART", "DOMAIN", "PHONE", "CARD", "IBAN", "SSN", "IP", "PERSON", "ADDRESS", "BIRTHDATE", "DATE", "PII"]);

const MAX_PATTERNS_PER_ENV = 40;
const ENV_KEY_RE = /^[A-Za-z0-9_.-]{1,64}$/;

const isObject = (v: unknown): v is Record<string, unknown> => typeof v === "object" && v !== null && !Array.isArray(v);

/** Thrown for a change the settings can't take; the message is for the user. */
export class PiiSettingsError extends Error {}

function cleanPatterns(raw: unknown, strict: boolean): PiiCustomPattern[] {
  if (!Array.isArray(raw)) {
    if (strict) throw new PiiSettingsError("Patterns must be a list.");
    return [];
  }
  if (strict && raw.length > MAX_PATTERNS_PER_ENV) throw new PiiSettingsError(`At most ${MAX_PATTERNS_PER_ENV} patterns per environment.`);
  const out: PiiCustomPattern[] = [];
  const names = new Set<string>();
  for (const item of raw.slice(0, MAX_PATTERNS_PER_ENV)) {
    if (!isObject(item)) continue;
    const p: PiiCustomPattern = {
      name: String(item.name ?? "").trim().slice(0, 40),
      pattern: String(item.pattern ?? ""),
      ...(item.ignoreCase === true ? { ignoreCase: true } : {}),
    };
    const problem = customPatternProblem(p, BUILTIN_TOKEN_TYPES);
    const type = customTypeName(p.name);
    if (problem === null && names.has(type)) {
      if (strict) throw new PiiSettingsError(`Two patterns are named "${p.name}". Give each its own name.`);
      continue;
    }
    if (problem !== null) {
      if (strict) throw new PiiSettingsError(`${p.name || "A pattern"}: ${problem}`);
      continue;
    }
    names.add(type);
    out.push(p);
  }
  return out;
}

/**
 * Settings from stored or posted JSON. Lenient (`strict` false) for the file: anything it doesn't
 * understand reads as the default. Strict for a change from the UI: a bad value is refused with
 * the reason.
 */
export function parsePiiSettings(raw: unknown, strict = false): PiiSettings {
  const src = isObject(raw) ? raw : {};
  const bad = (message: string): void => {
    if (strict) throw new PiiSettingsError(message);
  };

  const defaults: Record<string, boolean> = {};
  if (isObject(src.defaults)) {
    for (const [env, on] of Object.entries(src.defaults)) {
      if (!ENV_KEY_RE.test(env)) bad(`"${env}" is not an environment key.`);
      // Both are kept: on is the default, so an environment turned off has to say so.
      else if (typeof on === "boolean") defaults[env] = on;
      else bad(`PII mode's default for "${env}" must be true or false.`);
    }
  }

  const types = { ...DEFAULT_PII_SETTINGS.types };
  if (isObject(src.types)) {
    for (const key of PII_TYPES) if (typeof src.types[key] === "boolean") types[key as PiiTypeKey] = src.types[key] as boolean;
  }

  let emailForm = DEFAULT_PII_SETTINGS.emailForm;
  if (src.emailForm !== undefined) {
    if (PII_EMAIL_FORMS.includes(src.emailForm as PiiEmailForm)) emailForm = src.emailForm as PiiEmailForm;
    else bad("Email addresses must be masked in parts or whole.");
  }

  let dates = DEFAULT_PII_SETTINGS.dates;
  if (src.dates !== undefined) {
    if (PII_DATE_MODES.includes(src.dates as PiiSettings["dates"])) dates = src.dates as PiiSettings["dates"];
    else bad("Dates must be off, birth or all.");
  }

  const patterns: Record<string, PiiCustomPattern[]> = {};
  if (isObject(src.patterns)) {
    for (const [env, list] of Object.entries(src.patterns)) {
      if (!ENV_KEY_RE.test(env)) {
        bad(`"${env}" is not an environment key.`);
        continue;
      }
      const cleaned = cleanPatterns(list, strict);
      if (cleaned.length > 0) patterns[env] = cleaned;
    }
  }

  const columns: PiiSettings["columns"] = {};
  if (isObject(src.columns)) {
    for (const [connection, cols] of Object.entries(src.columns)) {
      if (!isObject(cols)) continue;
      const kept: Record<string, PiiColumnClass> = {};
      for (const [path, cls] of Object.entries(cols)) {
        if (!(PII_COLUMN_CLASSES as readonly string[]).includes(String(cls))) {
          bad(`"${String(cls)}" is not a column type.`);
          continue;
        }
        if (path.split(".").length < 2 || path.length > 300) {
          bad(`"${path}" is not a column (write table.column or database.table.column).`);
          continue;
        }
        kept[path.toLowerCase()] = cls as PiiColumnClass;
      }
      if (Object.keys(kept).length > 0) columns[connection] = kept;
    }
  }

  const policies = (value: unknown): Record<string, PiiToolPolicy> => {
    const out: Record<string, PiiToolPolicy> = {};
    if (!isObject(value)) return out;
    for (const [id, policy] of Object.entries(value)) {
      if ((PII_TOOL_POLICIES as readonly string[]).includes(String(policy)) && id.length <= 120) out[id] = policy as PiiToolPolicy;
      else bad(`"${String(policy)}" is not a tool policy.`);
    }
    return out;
  };
  const tools = isObject(src.tools) ? { groups: policies(src.tools.groups), mcp: policies(src.tools.mcp) } : { groups: {}, mcp: {} };

  let strictness = DEFAULT_PII_SETTINGS.strictness;
  if (src.strictness !== undefined) {
    if (src.strictness === "block" || src.strictness === "warn") strictness = src.strictness;
    else bad("Strictness must be block or warn.");
  }

  return { defaults, types, emailForm, dates, patterns, columns, tools, strictness, maskLocalModels: src.maskLocalModels === true };
}

/** Reads and writes one settings file, re-reading it only when it changes on disk. */
export class PiiSettingsStore {
  private cached: { mtimeMs: number; size: number; settings: PiiSettings } | null = null;

  constructor(readonly path: string) {}

  read(): PiiSettings {
    let stat: { mtimeMs: number; size: number };
    try {
      stat = statSync(this.path);
    } catch {
      this.cached = null;
      return parsePiiSettings(undefined);
    }
    if (this.cached && this.cached.mtimeMs === stat.mtimeMs && this.cached.size === stat.size) return this.cached.settings;
    let settings: PiiSettings;
    try {
      settings = parsePiiSettings(JSON.parse(readFileSync(this.path, "utf8")));
    } catch {
      settings = parsePiiSettings(undefined);
    }
    this.cached = { mtimeMs: stat.mtimeMs, size: stat.size, settings };
    return settings;
  }

  exists(): boolean {
    return existsSync(this.path);
  }

  /** Replaces the fields given; a bad value throws `PiiSettingsError` and nothing is written. */
  update(patch: unknown): PiiSettings {
    if (!isObject(patch)) throw new PiiSettingsError("Expected an object of settings.");
    const current = this.read();
    const merged = parsePiiSettings({ ...current, ...patch }, true);
    mkdirSync(dirname(this.path), { recursive: true });
    writeFileSync(this.path, `${JSON.stringify(merged, null, 2)}\n`, "utf8");
    this.cached = null;
    return merged;
  }
}

/** The settings key of an environment: "default" for the base config. */
export function envSettingsKey(envKey: string | null | undefined): string {
  return envKey && envKey !== "default" ? envKey : "default";
}

/** Whether PII mode is on by default for chats in this environment: on unless the user turned it off there. */
export function envDefaultOn(settings: PiiSettings, envKey: string | null | undefined): boolean {
  return piiEnvDefaultOn(settings.defaults, envSettingsKey(envKey));
}

/** The user's patterns for an environment: the base ones, then that environment's own. */
export function patternsForEnv(settings: PiiSettings, envKey: string | null | undefined): PiiCustomPattern[] {
  const key = envSettingsKey(envKey);
  const base = settings.patterns.default ?? [];
  return key === "default" ? base : [...base, ...(settings.patterns[key] ?? [])];
}

/** What the user says a column holds, if they said: by database.table.column, else by table.column. */
export function columnOverride(settings: PiiSettings, connection: string, database: string, table: string, column: string): PiiColumnClass | undefined {
  const cols = settings.columns[connection];
  if (!cols) return undefined;
  const t = table.toLowerCase();
  const c = column.toLowerCase();
  // A table written schema.table is matched whole and by its last part.
  const bare = t.split(".").pop()!;
  return cols[`${database.toLowerCase()}.${t}.${c}`] ?? cols[`${t}.${c}`] ?? cols[`${database.toLowerCase()}.${bare}.${c}`] ?? cols[`${bare}.${c}`];
}
