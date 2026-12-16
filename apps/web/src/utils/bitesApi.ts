import { useEffect, useMemo, useSyncExternalStore } from "react";
import {
  compileBites,
  type Bite,
  type BiteCatalogResponse,
  type BiteDraft,
  type BiteLookup,
  type BiteLookupError,
  type BiteLookupResult,
  type BiteRecognizer,
  type BiteSurface,
  type BitesListResponse,
  type BiteView,
  type CompiledBites,
} from "@rye/shared";
import { publish, useSyncRefresh } from "./sync";
import { openAppPath, settingsPath } from "./routes";
import {
  LOOKUP_CACHE_MAX,
  keepsAnswer,
  lookupCacheKey,
  lookupFreshness,
  lookupPlan,
  replacesEntry,
  underlinesOn,
  waitingToDrop,
  type LookupAnswer,
  type LookupEntry,
} from "./biteView";

/*
 * Bites in the web app (docs/design/bites.md §7.3): one copy of the definitions per tab, for the chat's environment,
 * compiled once per definitions version (like utils/profile.ts). Lookups are cached in the tab (fresh 5 minutes,
 * shown stale while checked again up to 30), at most 2 run at once (6 more wait), and none is ever aborted ("Lookups"
 * below).
 *
 * A Rye with no bites asks `GET /bites/` once per tab (and when the environment changes), which creates nothing.
 */

interface State {
  list: BitesListResponse | null;
  env: string | null;
  /** Compiled once per (definitions version, environment). */
  compiled: CompiledBites;
  byId: Map<number, BiteView>;
}

const EMPTY: CompiledBites = { bites: [] };
let state: State = { list: null, env: null, compiled: EMPTY, byId: new Map() };
let requestedEnv: string | null = null;
let inflight: Promise<void> | null = null;
let stale = true;
const listeners = new Set<() => void>();

function set(list: BitesListResponse, env: string | null) {
  const same = state.list && state.env === env && state.list.definitionsVersion === list.definitionsVersion && JSON.stringify(state.list.bites.map((b) => b.underline)) === JSON.stringify(list.bites.map((b) => b.underline));
  const byId = new Map(list.bites.map((b) => [b.id, b]));
  // Only bites that underline here are compiled: an empty set costs a reply nothing.
  const compiled = same ? state.compiled : compileBites(list.bites.filter((b) => b.underline));
  state = { list, env, compiled, byId };
  for (const l of listeners) l();
}

function refresh(): Promise<void> {
  const env = requestedEnv;
  stale = false;
  inflight ??= fetch(`/bites/${env ? `?env=${encodeURIComponent(env)}` : ""}`)
    .then((res) => (res.ok ? (res.json() as Promise<BitesListResponse>) : null))
    .then((json) => {
      if (json && Array.isArray(json.bites)) set(json, env);
    })
    .catch(() => {})
    .finally(() => {
      inflight = null;
      if (requestedEnv !== env) void refresh();
    });
  return inflight;
}

/** The chat's environment ("default" or a key); the definitions are re-read when it changes. */
export function setBitesEnv(env: string | null | undefined): void {
  const next = env && env !== "default" ? env : null;
  if (next === requestedEnv && !stale) return;
  requestedEnv = next;
  // Lookups aren't cleared: the environment is part of their key.
  void refresh();
}

function subscribe(listener: () => void) {
  listeners.add(listener);
  return () => {
    listeners.delete(listener);
  };
}

/** The bites, compiled, for the environment last set; refetched on the `bites` sync topic. */
export function useBites(): State & { loaded: boolean } {
  const current = useSyncExternalStore(subscribe, () => state);
  useEffect(() => {
    if (stale) void refresh();
  }, []);
  // This runs on every focus of the window too, so it must not clear the lookups (it did, and every hover after
  // switching back to the window asked again); an edited bite has a new definitions version, so a new key.
  useSyncRefresh("bites", () => {
    void refresh();
  });
  return { ...current, loaded: current.list !== null };
}

/** The bites of a surface ("replies", "messages") as a matcher: the compiled set and which ids may mark there. */
export function useBiteMatcher(surface: BiteSurface): { compiled: CompiledBites; allowed: (id: number) => boolean } | null {
  const { compiled, byId } = useBites();
  return useMemo(() => {
    if (compiled.bites.length === 0) return null;
    return { compiled, allowed: (id: number) => {
      const b = byId.get(id);
      return Boolean(b && underlinesOn(b, surface));
    } };
  }, [compiled, byId, surface]);
}

export function biteById(id: number): BiteView | undefined {
  return state.byId.get(id);
}

/** The environment the definitions were read for. */
export function bitesEnv(): string | null {
  return state.env;
}

// ── Lookups ──────────────────────────────────────────────────────────────────

/*
 * The tab's answers, shared by every card and expanded view (any message, any chat): keyed by environment,
 * definitions version, bite, lookup and value (`lookupCacheKey`), fresh for 5 minutes and shown stale while asked
 * again up to 30 (`lookupFreshness` in biteView.ts says why). Requests are never aborted: one a card stopped waiting
 * for still finishes into the cache, so the next hover shows it at once. At most 2 run at once and 6 wait; when the
 * queue is full the oldest waiting request nobody is watching is dropped (`waitingToDrop`).
 *
 * The cache is never cleared: a new environment or an edited bite is a new key. (It used to be cleared on every
 * `bites` sync refresh, which runs whenever the window is focused or shown again, and a card that closed before its
 * answer aborted the request: both made a hover ask again.)
 */

export type { LookupAnswer };

const MAX_RUNNING = 2;
const MAX_WAITING = 6;

/** What a card or view sees for one key: the cached answer, whether a request is going, and whether it was forced. */
export interface LookupSnapshot {
  entry?: LookupEntry;
  pending: boolean;
  forced: boolean;
}

const cache = new Map<string, LookupEntry>();
const requests = new Map<string, { forced: boolean; requestedAt: number }>();
const watchers = new Map<string, number>();
const snapshots = new Map<string, LookupSnapshot>();
const lookupListeners = new Set<() => void>();
const NOTHING: LookupSnapshot = { pending: false, forced: false };
let running = 0;
const waiting: Array<{ key: string; start: () => void; drop: () => void }> = [];

function lookupChanged(key: string) {
  snapshots.delete(key);
  for (const l of lookupListeners) l();
}

function subscribeLookups(listener: () => void) {
  lookupListeners.add(listener);
  return () => {
    lookupListeners.delete(listener);
  };
}

/** The snapshot for a key, the same object until it changes (for `useSyncExternalStore`). */
function lookupSnapshot(key: string): LookupSnapshot {
  let snap = snapshots.get(key);
  if (!snap) {
    const entry = cache.get(key);
    const going = requests.get(key);
    snap = entry || going ? { entry, pending: Boolean(going), forced: going?.forced ?? false } : NOTHING;
    snapshots.set(key, snap);
  }
  return snap;
}

function remember(key: string, entry: LookupEntry) {
  cache.delete(key);
  cache.set(key, entry);
  while (cache.size > LOOKUP_CACHE_MAX) {
    const oldest = cache.keys().next().value as string;
    cache.delete(oldest);
    snapshots.delete(oldest);
  }
}

function slot(key: string): Promise<void> {
  if (running < MAX_RUNNING) {
    running++;
    return Promise.resolve();
  }
  return new Promise<void>((resolve, reject) => {
    waiting.push({
      key,
      start: () => {
        running++;
        resolve();
      },
      drop: () => reject(new DOMException("Dropped", "AbortError")),
    });
    if (waiting.length > MAX_WAITING) {
      const i = waitingToDrop(waiting.map((w) => ({ watched: (watchers.get(w.key) ?? 0) > 0 })));
      waiting.splice(i, 1)[0].drop();
    }
  });
}

function release() {
  running = Math.max(0, running - 1);
  waiting.shift()?.start();
}

interface LookupTarget {
  bite: number;
  value: string;
  /** One lookup alone (the expanded view); none: the first that finds a row (the card). */
  lookup?: number;
}

/** The key for a target in the environment and definitions the tab has now. */
function keyFor(t: LookupTarget): string {
  return lookupCacheKey({ env: state.env, version: state.list?.definitionsVersion ?? 0, ...t });
}

/**
 * Asks the server for a target's answer and puts it in the cache. A request for the same key already going is
 * shared, unless `force` ("Look up again"), whose later answer then wins. Never aborted.
 */
function requestLookup(t: LookupTarget, key: string, force = false): void {
  if (requests.has(key) && !force) return;
  const env = state.env;
  const requestedAt = Date.now();
  const mine = { forced: force, requestedAt };
  requests.set(key, mine);
  lookupChanged(key);
  void (async () => {
    try {
      await slot(key);
    } catch {
      if (requests.get(key) === mine) requests.delete(key);
      lookupChanged(key);
      return;
    }
    let answer: LookupAnswer;
    try {
      const res = await fetch("/bites/lookup", {
        method: "POST",
        headers: { "Content-Type": "application/json" },
        body: JSON.stringify({ bite: t.bite, value: t.value, env: env ?? "default", ...(t.lookup === undefined ? {} : { lookup: t.lookup }) }),
      });
      const json = (await res.json().catch(() => ({ error: `HTTP ${res.status}`, code: "failed" }))) as BiteLookupResult | BiteLookupError;
      answer = res.ok ? { result: json as BiteLookupResult } : { error: json as BiteLookupError };
    } catch {
      answer = { error: { error: "The lookup couldn't be run.", code: "failed" } };
    } finally {
      release();
    }
    if (keepsAnswer(answer) && replacesEntry(cache.get(key), requestedAt)) remember(key, { at: Date.now(), requestedAt, answer });
    if (requests.get(key) === mine) requests.delete(key);
    lookupChanged(key);
  })();
}

/** What a card or view shows for a target: the answer it may show, whether it is (re)checking, and Look up again. */
export interface BiteLookupState {
  /** Null before anything is known; `loading` while asking with nothing to show (or after Look up again). */
  lookup: { loading: boolean; result?: BiteLookupResult; error?: BiteLookupError } | null;
  /** When the shown answer was looked up. */
  at?: number;
  /** A request is going while an answer is shown (a stale one being checked again). */
  refreshing: boolean;
  again: () => void;
}

/**
 * A bite's answer for a value in the chat's environment, from the tab's cache at once whenever it has one. While
 * `active` (a card that has stayed open a moment, a pinned card, the expanded view) it asks when the cache has nothing
 * fresh. `standIn` gives an answer to show (and not ask for) while this key has none: in the expanded view, the
 * card's answer for the one lookup that gave it (`answerForLookup`).
 */
export function useBiteLookup(
  target: LookupTarget & { hasLookups: boolean },
  active: boolean,
  standIn?: (any: LookupAnswer | undefined) => LookupAnswer | undefined,
): BiteLookupState {
  useBites();
  const { bite, value, lookup, hasLookups } = target;
  const key = keyFor({ bite, value, lookup });
  const anyKey = keyFor({ bite, value });
  const snap = useSyncExternalStore(subscribeLookups, () => lookupSnapshot(key));
  const anySnap = useSyncExternalStore(subscribeLookups, () => lookupSnapshot(anyKey));
  const now = Date.now();
  const freshness = lookupFreshness(snap.entry, now);
  const anyEntry = lookupFreshness(anySnap.entry, now) === "fresh" ? anySnap.entry : undefined;
  const borrowed = freshness === "miss" && !snap.pending && standIn ? standIn(anyEntry?.answer) : undefined;

  useEffect(() => {
    if (!active || !hasLookups) return;
    watchers.set(key, (watchers.get(key) ?? 0) + 1);
    return () => {
      const n = (watchers.get(key) ?? 1) - 1;
      if (n <= 0) watchers.delete(key);
      else watchers.set(key, n);
    };
  }, [active, hasLookups, key]);

  const borrowing = Boolean(borrowed);
  useEffect(() => {
    if (!active || !hasLookups || borrowing) return;
    if (lookupPlan(lookupFreshness(snap.entry, Date.now()), snap.pending).ask) requestLookup({ bite, value, lookup }, key);
  }, [active, hasLookups, key, snap, borrowing, bite, value, lookup]);

  const again = () => requestLookup({ bite, value, lookup }, key, true);
  if (snap.forced && snap.pending) return { lookup: { loading: true }, refreshing: false, again };
  if (lookupPlan(freshness, snap.pending).show && snap.entry) return { lookup: { loading: false, ...snap.entry.answer }, at: snap.entry.at, refreshing: snap.pending, again };
  if (borrowed && anyEntry) return { lookup: { loading: false, ...borrowed }, at: anyEntry.at, refreshing: false, again };
  if (snap.pending) return { lookup: { loading: true }, refreshing: false, again };
  return { lookup: null, refreshing: false, again };
}

// ── Definitions ──────────────────────────────────────────────────────────────

async function send<T>(method: string, path: string, body?: unknown): Promise<T> {
  const res = await fetch(path, {
    method,
    headers: body === undefined ? undefined : { "Content-Type": "application/json" },
    body: body === undefined ? undefined : JSON.stringify(body),
  });
  const json = (await res.json().catch(() => ({}))) as T & { error?: string };
  if (!res.ok) throw new Error(json.error ?? `HTTP ${res.status}`);
  return json;
}

async function changed<T>(p: Promise<T>): Promise<T> {
  const out = await p;
  await refresh();
  return out;
}

/**
 * Re-read the list (Settings → Bites on opening): a bite the agent saved in a chat names that chat only once the
 * chat is stored, which is after the save's own re-read.
 */
export function refreshBites(): Promise<void> {
  return inflight ? inflight.then(() => refresh()) : refresh();
}

/**
 * After the agent saved a bite, in the authoring chat or any chat (save_bite_tool; its save goes through POST /chat/,
 * which the sync topics don't see): re-read the list here and tell the other tabs.
 */
export async function reloadBites(): Promise<void> {
  // A read already under way may have started before the save: wait for it, then read again.
  if (inflight) await inflight;
  await refresh();
  publish({ kind: "changed", topic: "bites" });
}

/**
 * The editor's column picker: tables and columns from the knowledge map's catalog (names and types only). Nothing is
 * built or queried for it; `available: false` when there is no catalog yet.
 */
export async function searchBiteCatalog(query: string, connection?: string, signal?: AbortSignal): Promise<BiteCatalogResponse> {
  const params = new URLSearchParams({ q: query });
  if (connection) params.set("connection", connection);
  const res = await fetch(`/bites/catalog?${params}`, { signal });
  if (!res.ok) throw new Error(`HTTP ${res.status}`);
  return (await res.json()) as BiteCatalogResponse;
}

export const createBite = (draft: BiteDraft) => changed(send<Bite>("POST", "/bites/", draft));
export const updateBite = (id: number, patch: Partial<BiteDraft>) => changed(send<Bite>("PATCH", `/bites/${id}`, patch));
export const deleteBite = (id: number) => changed(send<{ ok: true }>("DELETE", `/bites/${id}`));

/** The editor's Try: one lookup as written, never cached. */
export async function tryBiteLookup(id: number | "new", body: { recognizer: BiteRecognizer; name: string; lookup: BiteLookup; value: string; env: string | null }): Promise<LookupAnswer> {
  const res = await fetch(`/bites/${id}/lookups/try`, {
    method: "POST",
    headers: { "Content-Type": "application/json" },
    body: JSON.stringify({ ...body, env: body.env ?? "default" }),
  });
  const json = (await res.json().catch(() => ({ error: `HTTP ${res.status}`, code: "failed" }))) as BiteLookupResult | BiteLookupError;
  return res.ok ? { result: json as BiteLookupResult } : { error: json as BiteLookupError };
}

// ── Opening the editor from elsewhere ────────────────────────────────────────

/** What Settings → Bites opens with: a new bite (from "Make this a bite", with its value) or a bite to edit. */
export type BiteIntent = { kind: "new"; value?: string } | { kind: "edit"; id: number };

let pendingIntent: BiteIntent | null = null;
const intentListeners = new Set<() => void>();

/** Goes to Settings → Bites and opens the editor there (the card's "Edit this bite", the bar's "Make this a bite"). */
export function openBiteEditor(intent: BiteIntent): void {
  pendingIntent = intent;
  for (const l of intentListeners) l();
  openAppPath(settingsPath("bites"));
}

/** The intent waiting for the Bites page, once. */
export function takeBiteIntent(): BiteIntent | null {
  const i = pendingIntent;
  pendingIntent = null;
  return i;
}

export function onBiteIntent(listener: () => void): () => void {
  intentListeners.add(listener);
  return () => {
    intentListeners.delete(listener);
  };
}
