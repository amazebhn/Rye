import { useCallback, useEffect, useSyncExternalStore } from "react";
import { piiEnvDefaultOn, type PiiChatState, type PiiColumnInfo, type PiiProtectStatus, type PiiScanReport, type PiiSettings } from "@rye/shared";
import { useSyncRefresh } from "./sync";

// PII mode (docs/design/pii-mode.md): its settings (GET /pii/, PUT /pii/settings; Settings → Privacy and the policy
// column of Settings → Tools) and each chat's switch (GET/PUT /pii/chat/:sessionId; the chat's ⋯ menu). One copy per
// tab, like the profile: a change shows at once wherever it is read, and other tabs refetch on the "pii" sync topic.

export interface PiiEnvironment {
  key: string;
  name: string;
  /** The names of its database connections, for the column settings. */
  connections: string[];
}

export interface PiiOverview {
  settings: PiiSettings;
  environments: PiiEnvironment[];
  /** Whether the vault exists, where its key is kept, and what is wrong when it can't be opened. */
  vault: { vault: "none" | "ready" | "error"; key: "keychain" | "file" | "memory" | null; error?: string };
  columns: PiiColumnInfo[];
  mcpServers: string[];
}

let overview: PiiOverview | null = null;
/** Null until asked; false when the server has no PII mode (an older server): everything about it stays hidden. */
let available: boolean | null = null;
let inflight: Promise<void> | null = null;
const chats = new Map<string, PiiChatState>();
const asked = new Set<string>();
const listeners = new Set<() => void>();
let version = 0;

function changed() {
  version++;
  for (const l of listeners) l();
}

function subscribe(listener: () => void) {
  listeners.add(listener);
  return () => { listeners.delete(listener); };
}

function isOverview(json: unknown): json is PiiOverview {
  return typeof json === "object" && json !== null && typeof (json as PiiOverview).settings === "object" && Array.isArray((json as PiiOverview).environments);
}

export function refreshPii(): Promise<void> {
  inflight ??= fetch("/pii/")
    .then(async (res) => {
      const json = res.ok ? ((await res.json().catch(() => null)) as unknown) : null;
      if (isOverview(json)) {
        overview = json;
        available = true;
      } else if (available === null) available = false;
      // Every chat's switch may read differently now (a default changed, the vault appeared).
      chats.clear();
      asked.clear();
      changed();
    })
    .catch(() => { if (available === null) { available = false; changed(); } })
    .finally(() => { inflight = null; });
  return inflight;
}

/** Saves some settings; resolves to everything as stored, or throws with the server's reason. */
export async function savePiiSettings(patch: Partial<PiiSettings>): Promise<PiiOverview> {
  const res = await fetch("/pii/settings", { method: "PUT", headers: { "Content-Type": "application/json" }, body: JSON.stringify(patch) });
  const json = (await res.json().catch(() => ({}))) as PiiOverview & { error?: string };
  if (!res.ok || !isOverview(json)) throw new Error(json.error ?? `HTTP ${res.status}`);
  overview = json;
  available = true;
  chats.clear();
  asked.clear();
  changed();
  return json;
}

/** The settings and what they apply to; null until fetched. `available` false: this server has no PII mode. */
export function usePiiOverview(): { overview: PiiOverview | null; available: boolean | null } {
  useSyncExternalStore(subscribe, () => version);
  useEffect(() => { if (available === null) void refreshPii(); }, []);
  useSyncRefresh("pii", () => void refreshPii());
  return { overview, available };
}

const envKeyOf = (env: string | undefined) => env || "default";

/** PII mode for a chat with no session yet: its environment's default. */
function defaultFor(env: string | undefined): PiiChatState {
  return { enabled: overview ? piiEnvDefaultOn(overview.settings.defaults, envKeyOf(env)) : false, source: "environment" };
}

/**
 * Whether a chat's own state is worth asking for: a vault exists (a chat's switch was used, or a chat ran in PII mode)
 * or an environment is on by default (every one is, unless turned off). Otherwise each chat shows its environment's
 * default without a request.
 */
export function piiInUse(of: PiiOverview | null): boolean {
  if (of === null) return false;
  if (of.vault.vault !== "none") return true;
  const defaults = of.settings.defaults;
  return piiEnvDefaultOn(defaults, "default") || Object.values(defaults).some(Boolean);
}

const inUse = () => piiInUse(overview);

async function fetchChat(sessionId: string, env: string | undefined): Promise<void> {
  const key = `${sessionId}\n${envKeyOf(env)}`;
  if (asked.has(key)) return;
  asked.add(key);
  try {
    const res = await fetch(`/pii/chat/${encodeURIComponent(sessionId)}?env=${encodeURIComponent(envKeyOf(env))}`);
    const json = (await res.json().catch(() => null)) as PiiChatState | null;
    if (res.ok && json && typeof json.enabled === "boolean") {
      chats.set(key, json);
      changed();
    }
  } catch {
    asked.delete(key);
  }
}

export interface ChatPii {
  /** False: this server has no PII mode; show nothing. */
  available: boolean;
  state: PiiChatState;
  /** Flips the chat's switch. Rejects with the server's reason. */
  set: (enabled: boolean) => Promise<void>;
}

/**
 * One chat's PII mode. With a session it is the server's answer (the chat's own switch, else its environment's
 * default). Without one (a new chat) it is `pending` when the user chose, else the default, and `setPending` keeps the
 * choice until the first message carries it (`pii` on POST /chat/).
 */
export function useChatPii(sessionId: string | undefined, env: string | undefined, pending: boolean | null, setPending: (next: boolean | null) => void): ChatPii {
  useSyncExternalStore(subscribe, () => version);
  useEffect(() => { if (available === null) void refreshPii(); }, []);
  useSyncRefresh("pii", () => void refreshPii());
  const use = inUse();
  useEffect(() => {
    // Nothing to ask while no chat can be in PII mode: a Rye that doesn't use it makes no request per chat.
    if (sessionId && use) void fetchChat(sessionId, env);
  }, [sessionId, env, use, version]);

  const key = sessionId ? `${sessionId}\n${envKeyOf(env)}` : "";
  const state: PiiChatState = sessionId ? (chats.get(key) ?? defaultFor(env)) : pending !== null ? { enabled: pending, source: "chat" } : defaultFor(env);

  const set = useCallback(
    async (enabled: boolean) => {
      if (!sessionId) {
        setPending(enabled);
        return;
      }
      const res = await fetch(`/pii/chat/${encodeURIComponent(sessionId)}`, {
        method: "PUT",
        headers: { "Content-Type": "application/json" },
        body: JSON.stringify({ enabled, env: envKeyOf(env) }),
      });
      const json = (await res.json().catch(() => ({}))) as PiiChatState & { error?: string };
      if (!res.ok || typeof json.enabled !== "boolean") throw new Error(json.error ?? `HTTP ${res.status}`);
      chats.set(key, { enabled: json.enabled, source: json.source });
      // The vault may have just been created: the overview's "in use" follows.
      if (overview && overview.vault.vault === "none") overview = { ...overview, vault: { ...overview.vault, vault: "ready" } };
      changed();
    },
    [sessionId, env, key, setPending],
  );

  return { available: available === true, state, set };
}

// Chats from before PII mode (Settings → Privacy): POST /pii/scan reads them and changes nothing; POST /pii/protect
// masks what it finds in the background, followed with GET /pii/protect. The answers hold counts, types, chat ids and
// titles only, never a value.

async function piiJson<T>(path: string, method: "GET" | "POST"): Promise<T> {
  const res = await fetch(path, method === "POST" ? { method, headers: { "Content-Type": "application/json" }, body: "{}" } : undefined);
  const json = (await res.json().catch(() => ({}))) as T & { error?: string };
  if (!res.ok) throw new Error(json.error ?? `HTTP ${res.status}`);
  return json;
}

/** Which chats in PII mode still hold values a model could read back. Writes nothing. */
export const scanPiiChats = () => piiJson<PiiScanReport>("/pii/scan", "POST");
/** Starts masking them; rejects with the server's reason (one is already going, the vault can't be opened). */
export const startPiiProtect = () => piiJson<PiiProtectStatus>("/pii/protect", "POST");
/** Where the protect pass stands, or how the last one ended. */
export const piiProtectStatus = () => piiJson<PiiProtectStatus>("/pii/protect", "GET");

/**
 * A new chat's first message carried the user's choice and the server gave the chat a session: the choice is now
 * that session's switch, known here without asking.
 */
export function rememberChatPii(sessionId: string, env: string | undefined, enabled: boolean): void {
  const key = `${sessionId}\n${envKeyOf(env)}`;
  chats.set(key, { enabled, source: "chat" });
  asked.add(key);
  if (overview && overview.vault.vault === "none") overview = { ...overview, vault: { ...overview.vault, vault: "ready" } };
  changed();
}
