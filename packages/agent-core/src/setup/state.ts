/**
 * What the server remembers about setup, and whether this install is new (docs/design/onboarding.md §5.1).
 *
 * Kept in DATA_DIR/setup-state.json until the app's settings move to settings.toml (§6.4, phase 4), where it becomes
 * `[setup]`. **Written only on the user's own actions** (Set up Rye, Finish later, a skipped step, Start chatting, a
 * kit): looking at the page writes nothing.
 */

import { existsSync, mkdirSync, readdirSync, readFileSync, renameSync, writeFileSync } from "node:fs";
import { dirname, join } from "node:path";
import { EMPTY_SETUP_STATE, SETUP_STEPS, type FirstRun, type SetupState, type SetupStepId } from "@rye/shared";

export const SETUP_STATE_FILE = "setup-state.json";

const isStep = (v: unknown): v is SetupStepId => typeof v === "string" && (SETUP_STEPS as readonly string[]).includes(v);
const time = (v: unknown): number | null => (typeof v === "number" && Number.isFinite(v) && v > 0 ? v : null);

/** A stored state, every field checked; anything unreadable reads as nothing done. */
export function parseSetupState(raw: unknown): SetupState {
  if (!raw || typeof raw !== "object") return { ...EMPTY_SETUP_STATE };
  const o = raw as Record<string, unknown>;
  const steps = (v: unknown) => (Array.isArray(v) ? [...new Set(v.filter(isStep))] : []);
  return {
    startedAt: time(o.startedAt),
    startedAs: o.startedAs === "new" || o.startedAs === "restored" ? o.startedAs : null,
    finishedAt: time(o.finishedAt),
    dismissedAt: time(o.dismissedAt),
    skipped: steps(o.skipped),
    completed: steps(o.completed),
    kits: Array.isArray(o.kits) ? [...new Set(o.kits.filter((k): k is string => typeof k === "string" && k.length <= 60))] : [],
  };
}

export class SetupStateStore {
  constructor(readonly file: string) {}

  read(): SetupState {
    try {
      if (!existsSync(this.file)) return { ...EMPTY_SETUP_STATE };
      return parseSetupState(JSON.parse(readFileSync(this.file, "utf8")));
    } catch {
      return { ...EMPTY_SETUP_STATE };
    }
  }

  /** Applies `change` to the stored state and writes it (temp file and rename). */
  update(change: (state: SetupState) => SetupState): SetupState {
    const next = parseSetupState(change(this.read()));
    mkdirSync(dirname(this.file), { recursive: true });
    const temp = `${this.file}.tmp`;
    writeFileSync(temp, JSON.stringify(next, null, 2), "utf8");
    renameSync(temp, this.file);
    return next;
  }
}

/**
 * Files in the data folder that only an install in use has: the app's settings (written only by the UI), and stores
 * created on first use (tasks, notes, bites, boards, code sessions, the journal, the investigation log…). Any one of
 * them means this Rye has been used, so it is never "new". The stores every server creates at start (chats.db,
 * memory.db, knowledge.db, agents.db, sops.db…) are not here: chats are counted instead.
 */
export const IN_USE_FILES = [
  "model-settings.json",
  "agent-settings.json",
  "user-profile.json",
  "model-pricing.json",
  "pii-settings.json",
  "pii-vault.db",
  "active-env",
  "chats.json",
  "chat-folders.json",
  "goals.json",
  "custom-tools.json",
  "tasks.db",
  "notes.db",
  "bites.db",
  "board.db",
  "code.db",
  "journal.db",
  "history.db",
  "relations.db",
] as const;

/** Folders that hold something only once Rye has been used (a session file, an uploaded file, a skill). */
export const IN_USE_DIRS = ["sessions", "attachments", "skills", "artifacts", "results"] as const;

/**
 * What a server writes into those folders at start, before anyone uses it (checked on a fresh data dir): the
 * attachment store opens `attachments/attachments.db` and the skills migration leaves a dot file.
 */
const STARTUP_FILE = /^attachments\.db(?:-wal|-shm|-journal)?$/;

/** The in-use signals present in `dataDir` (names only), for `firstRunState`. */
export function inUseSignals(dataDir: string): string[] {
  const found: string[] = IN_USE_FILES.filter((name) => existsSync(join(dataDir, name)));
  for (const dir of IN_USE_DIRS) {
    try {
      if (readdirSync(join(dataDir, dir)).some((name) => !name.startsWith(".") && !STARTUP_FILE.test(name))) found.push(`${dir}/`);
    } catch {
      // Not there: not a signal.
    }
  }
  return found;
}

export interface FirstRunInput {
  /** Chats in chats.db (any kind). */
  chatCount: number;
  state: SetupState;
  /** `inUseSignals(DATA_DIR)` */
  signals: string[];
  /** config.toml exists. */
  configFile: boolean;
}

/**
 * "new", "restored" or false. **An install that already works is never new:** chats, or any in-use file, make it
 * false, as does having finished or put off setup. Once Set up Rye was pressed, a reload carries on with the
 * checklist (the user's own setup writes settings files, which would otherwise end it) until it is finished, put off,
 * or a chat exists.
 */
export function firstRunState(input: FirstRunInput): FirstRun {
  const { state } = input;
  if (state.finishedAt || state.dismissedAt) return false;
  if (input.chatCount > 0) return false;
  if (state.startedAt) return state.startedAs ?? "new";
  if (input.signals.length > 0) return false;
  return input.configFile ? "restored" : "new";
}
