/**
 * Your code: the one list of repos Rye knows (`[[repos]]` in config.toml), each read by code search, `read_code_tool`
 * and the git tools (`search`, on by default) and/or allowed for code sessions (`sessions`, off by default).
 *
 * The older keys still work and are merged in here, so nothing else reads them:
 * - `[[code_search.repos]]` (name and path) is a repo with `search` on;
 * - `[[code.repos]]` (name, path, base, setup, checks…) is a repo with `sessions` on and those fields.
 *
 * Entries are merged when they name the same folder **and** the same name: a repo listed under both old keys with one
 * name is one entry with both on. A folder listed under two different names stays two entries, so neither the names
 * code search prints (`[api] src/a.ts:12`) nor the name a code session was started on change.
 *
 * `code_search.repos_root` (repos found under a folder) is not part of this list: code search adds them itself
 * (`discoverRepos` in tools/code-search.ts).
 *
 * Environments don't change any of this (`settingsForEnv` leaves `repos`, `code_search` and `code` alone).
 * Light on purpose: types only, so the tool registry can use it without loading the code engines.
 */

import { resolve } from "node:path";
import type { Settings } from "./config.js";
import type { CodeConfig, CodeRepoConfig } from "./code/types.js";

/** Where an entry came from: `[[repos]]`, `[[code_search.repos]]` or `[[code.repos]]`. */
export type RepoSource = "repos" | "code_search" | "code";
/** An older key in use, as Settings → Code names it. */
export type LegacyRepoKey = "code_search.repos" | "code.repos";

export interface ConfiguredRepo extends CodeRepoConfig {
  /** Code search, read_code and the git tools read it. */
  search: boolean;
  /** Code sessions may work in it. */
  sessions: boolean;
  /** Every key that listed it, in config order. */
  sources: RepoSource[];
}

type RepoSettings = Pick<Settings, "repos" | "code_search" | "code">;

const keyOf = (name: string, path: string) => `${resolve(path)}\u0000${name}`;

/** The session fields of an entry (what `[[code.repos]]` holds). */
function sessionFields(r: CodeRepoConfig): Omit<CodeRepoConfig, "name" | "path"> {
  return {
    ...(r.base !== undefined ? { base: r.base } : {}),
    isolation: r.isolation,
    setup: [...r.setup],
    checks: [...r.checks],
    ...(r.policy ? { policy: r.policy } : {}),
    ...(r.allow_write ? { allow_write: [...r.allow_write] } : {}),
  };
}

/** Every configured repo: `[[repos]]` first, then the older keys merged in by folder and name. */
export function configuredRepos(s: RepoSettings): ConfiguredRepo[] {
  const out: ConfiguredRepo[] = [];
  const byKey = new Map<string, ConfiguredRepo>();
  const add = (name: string, path: string, source: RepoSource, apply: (r: ConfiguredRepo) => void) => {
    const key = keyOf(name, path);
    let r = byKey.get(key);
    if (!r) {
      r = { name, path, isolation: "clone", setup: [], checks: [], search: false, sessions: false, sources: [] };
      byKey.set(key, r);
      out.push(r);
    }
    if (!r.sources.includes(source)) r.sources.push(source);
    apply(r);
  };
  for (const e of s.repos ?? []) {
    add(e.name, e.path, "repos", (r) => {
      // A second [[repos]] entry for the same repo turns things on, never off.
      r.search ||= e.search;
      if (!r.sessions) Object.assign(r, sessionFields(e), { sessions: e.sessions });
    });
  }
  for (const e of s.code_search?.repos ?? []) add(e.name, e.path, "code_search", (r) => { r.search = true; });
  for (const e of s.code?.repos ?? []) {
    add(e.name, e.path, "code", (r) => {
      // [[repos]] sessions = true already gave its fields; the older entry fills in only an entry without them.
      if (!r.sessions) Object.assign(r, sessionFields(e), { sessions: true });
    });
  }
  return out;
}

/** The repos code search reads by name (before `repos_root`): `{name, path}` in config order. */
export function searchRepos(s: RepoSettings): Array<{ name: string; path: string }> {
  return configuredRepos(s).filter((r) => r.search).map((r) => ({ name: r.name, path: r.path }));
}

/** The repos code sessions may work in, as `[[code.repos]]` entries were. */
export function sessionRepos(s: RepoSettings): CodeRepoConfig[] {
  return configuredRepos(s)
    .filter((r) => r.sessions)
    .map((r) => ({ name: r.name, path: r.path, ...sessionFields(r) }));
}

/** `[code]` with its repos resolved: what the code runner and tools read. */
export function codeConfigOf(s: RepoSettings): CodeConfig {
  return { ...(s.code as CodeConfig), repos: sessionRepos(s) };
}

/** Code sessions are on: `[code] enabled` and at least one repo allows them. */
export function sessionsAllowed(s: RepoSettings): boolean {
  return s.code.enabled && sessionRepos(s).length > 0;
}

/** The older keys this config still uses (Settings → Code shows one line about them). */
export function legacyRepoKeys(s: RepoSettings): LegacyRepoKey[] {
  const keys: LegacyRepoKey[] = [];
  if ((s.code_search?.repos ?? []).length > 0) keys.push("code_search.repos");
  if ((s.code?.repos ?? []).length > 0) keys.push("code.repos");
  return keys;
}
