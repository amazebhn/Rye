import { useEffect, useSyncExternalStore } from "react";
import { useSyncRefresh } from "./sync";

// The user's profile (GET/PUT /profile/, Settings → Profile), shared by every component in this tab: saving it updates
// the greeting and every clock time at once, and other tabs refetch on the "profile" sync topic.

export type TimeFormat = "auto" | "12h" | "24h";
export type Tone = "default" | "concise" | "detailed" | "friendly" | "formal";

export interface UserProfile {
  name: string;
  /** An IANA time zone, or "" for this computer's. */
  timeZone: string;
  timeFormat: TimeFormat;
  tone: Tone;
  /** How agents should talk to the user, in their own words. */
  toneNote: string;
  /** What the user does (setup's About you), "" when not said. */
  role: string;
  /** How technical the user is; "" when not said. */
  background: "" | "code" | "sql" | "none";
}

export const EMPTY_PROFILE: UserProfile = { name: "", timeZone: "", timeFormat: "auto", tone: "default", toneNote: "", role: "", background: "" };

let profile: UserProfile = EMPTY_PROFILE;
let loaded = false;
let inflight: Promise<void> | null = null;
const listeners = new Set<() => void>();

function set(next: Partial<UserProfile>) {
  profile = { ...EMPTY_PROFILE, ...next };
  loaded = true;
  for (const l of listeners) l();
}

function refresh(): Promise<void> {
  inflight ??= fetch("/profile/")
    .then((res) => (res.ok ? (res.json() as Promise<Partial<UserProfile>>) : null))
    .then((json) => { if (json && typeof json.name === "string") set(json); })
    .catch(() => {})
    .finally(() => { inflight = null; });
  return inflight;
}

/** Saves part of the profile; resolves to the profile as stored, or throws with the server's message. */
export async function saveProfile(patch: Partial<UserProfile>): Promise<UserProfile> {
  const res = await fetch("/profile/", {
    method: "PUT",
    headers: { "Content-Type": "application/json" },
    body: JSON.stringify(patch),
  });
  const json = (await res.json().catch(() => ({}))) as Partial<UserProfile> & { error?: string };
  if (!res.ok || typeof json.name !== "string") throw new Error(json.error ?? `HTTP ${res.status}`);
  set(json);
  return profile;
}

/** Saves the name; resolves to the profile as stored (trimmed), or throws with the server's message. */
export function saveUserName(name: string): Promise<UserProfile> {
  return saveProfile({ name });
}

function subscribe(listener: () => void) {
  listeners.add(listener);
  return () => { listeners.delete(listener); };
}

/** The profile as last fetched, for code outside React (formatting a time in a table cell). */
export function currentProfile(): UserProfile {
  if (!loaded) void refresh();
  return profile;
}

/** The profile, plus whether it has been fetched yet. */
export function useUserProfile(): UserProfile & { loaded: boolean } {
  const current = useSyncExternalStore(subscribe, () => profile);
  const isLoaded = useSyncExternalStore(subscribe, () => loaded);
  useEffect(() => { if (!loaded) void refresh(); }, []);
  useSyncRefresh("profile", () => void refresh());
  return { ...current, loaded: isLoaded };
}

/** The first word of the name, for a greeting ("Sam" for "Sam Rivera"); "" when unset. */
export function firstName(name: string): string {
  return name.trim().split(/\s+/)[0] ?? "";
}
