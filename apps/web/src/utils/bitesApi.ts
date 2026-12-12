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
import { underlinesOn } from "./biteView";

/*
 * Bites in the web app (docs/design/bites.md §7.3): one copy of the definitions per tab, for the chat's environment,
 * compiled once per definitions version (like utils/profile.ts). Lookups are cached in the tab for 2 minutes, at most
 * 2 run at once (6 more wait; the oldest waiting is dropped), and a card that closes aborts its request.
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
  clearLookupCache();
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
  useSyncRefresh("bites", () => {
    clearLookupCache();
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

export type LookupAnswer = { result: BiteLookupResult } | { error: BiteLookupError };

const TAB_CACHE_MS = 120_000;
const MAX_RUNNING = 2;
const MAX_WAITING = 6;
const cache = new Map<string, { at: number; answer: LookupAnswer }>();
const shared = new Map<string, { promise: Promise<LookupAnswer>; users: number; controller: AbortController }>();
let running = 0;
const waiting: Array<{ start: () => void; drop: () => void }> = [];

function clearLookupCache() {
  cache.clear();
}

/** A cached answer, if one is fresh. */
export function cachedLookup(bite: number, value: string): LookupAnswer | null {
  const hit = cache.get(`${state.env ?? ""}|${bite}|${value}`);
  return hit && Date.now() - hit.at < TAB_CACHE_MS ? hit.answer : null;
}

function slot(signal: AbortSignal): Promise<void> {
  if (running < MAX_RUNNING) {
    running++;
    return Promise.resolve();
  }
  return new Promise<void>((resolve, reject) => {
    const entry = {
      start: () => {
        running++;
        resolve();
      },
      drop: () => reject(new DOMException("Dropped", "AbortError")),
    };
    waiting.push(entry);
    if (waiting.length > MAX_WAITING) waiting.shift()!.drop();
    signal.addEventListener("abort", () => {
      const i = waiting.indexOf(entry);
      if (i !== -1) {
        waiting.splice(i, 1);
        entry.drop();
      }
    }, { once: true });
  });
}

function release() {
  running = Math.max(0, running - 1);
  waiting.shift()?.start();
}

/**
 * A bite's answer for a value in the chat's environment. Identical requests share one; `signal` lets a card that
 * closes stop waiting (the request is aborted when no card waits for it any more). `force` skips the tab's cache.
 */
export async function lookupBite(bite: number, value: string, opts: { signal?: AbortSignal; force?: boolean } = {}): Promise<LookupAnswer> {
  const env = state.env;
  const key = `${env ?? ""}|${bite}|${value}`;
  if (!opts.force) {
    const hit = cachedLookup(bite, value);
    if (hit) return hit;
  } else cache.delete(key);
  let entry = shared.get(key);
  if (!entry || opts.force || entry.controller.signal.aborted) {
    const controller = new AbortController();
    const promise = (async (): Promise<LookupAnswer> => {
      try {
        await slot(controller.signal);
      } catch (err) {
        if (shared.get(key)?.controller === controller) shared.delete(key);
        throw err;
      }
      try {
        const res = await fetch("/bites/lookup", {
          method: "POST",
          headers: { "Content-Type": "application/json" },
          body: JSON.stringify({ bite, value, env: env ?? "default" }),
          signal: controller.signal,
        });
        const json = (await res.json().catch(() => ({ error: `HTTP ${res.status}`, code: "failed" }))) as BiteLookupResult | BiteLookupError;
        const answer: LookupAnswer = res.ok ? { result: json as BiteLookupResult } : { error: json as BiteLookupError };
        // A busy server isn't an answer to keep.
        if (res.ok || (json as BiteLookupError).code !== "busy") cache.set(key, { at: Date.now(), answer });
        return answer;
      } finally {
        release();
        if (shared.get(key)?.controller === controller) shared.delete(key);
      }
    })();
    entry = { promise, users: 0, controller };
    shared.set(key, entry);
  }
  const current = entry;
  current.users++;
  const leave = () => {
    current.users--;
    if (current.users <= 0) current.controller.abort();
  };
  opts.signal?.addEventListener("abort", leave, { once: true });
  try {
    return await (opts.signal
      ? Promise.race([current.promise, new Promise<never>((_, reject) => opts.signal!.addEventListener("abort", () => reject(new DOMException("Aborted", "AbortError")), { once: true }))])
      : current.promise);
  } finally {
    opts.signal?.removeEventListener("abort", leave);
    if (!opts.signal?.aborted) current.users--;
  }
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
  clearLookupCache();
  await refresh();
  return out;
}

/**
 * After the authoring chat saved a bite (its save goes through POST /chat/, which the sync topics don't see): re-read
 * the list here and tell the other tabs.
 */
export async function reloadBites(): Promise<void> {
  clearLookupCache();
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
