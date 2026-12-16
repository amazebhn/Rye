import { useCallback, useEffect, useRef, useState, useSyncExternalStore } from "react";
import type { PullJob, SetupAction, SetupOverview, SetupState, SetupStateResponse, SetupStepId } from "@rye/shared";
import { useSyncRefresh } from "./sync";

// Setup's checks and downloads (GET /setup/, docs/design/onboarding.md §4), one copy per tab, like utils/profile.ts:
// the first-run page and Settings → Setup read the same overview, refetched on the "setup" and "settings" topics and
// when the window is shown again. Downloads are the server's jobs; their progress comes over one event stream each.

export interface KitOffer {
  id: string;
  kind: "tasks" | "agent" | "notes";
  title: string;
  adds: string;
  applied: boolean;
}

export type SetupPayload = SetupOverview & { kits: KitOffer[] };

let overview: SetupPayload | null = null;
let error: string | null = null;
let inflight: Promise<void> | null = null;
const listeners = new Set<() => void>();
const emit = () => {
  for (const l of listeners) l();
};

/** Re-reads the overview (the checks run on the server: Ollama, databases). */
export function refreshSetup(): Promise<void> {
  inflight ??= fetch("/setup/")
    .then(async (res) => {
      if (!res.ok) throw new Error(`HTTP ${res.status}`);
      overview = (await res.json()) as SetupPayload;
      error = null;
      mergeStreams();
    })
    .catch((err) => {
      // The overview on screen stays; the page says it couldn't check.
      error = err instanceof Error ? err.message : String(err);
    })
    .finally(() => {
      inflight = null;
      emit();
    });
  return inflight;
}

function subscribe(listener: () => void) {
  listeners.add(listener);
  return () => void listeners.delete(listener);
}

/** The overview and whether the last check failed. */
export function useSetup(): { overview: SetupPayload | null; error: string | null; checking: boolean; refresh: () => Promise<void> } {
  const current = useSyncExternalStore(subscribe, () => overview);
  const err = useSyncExternalStore(subscribe, () => error);
  const checking = useSyncExternalStore(subscribe, () => inflight !== null);
  useEffect(() => {
    if (!overview) void refreshSetup();
  }, []);
  useSyncRefresh("setup", () => void refreshSetup());
  useSyncRefresh("settings", () => void refreshSetup());
  return { overview: current, error: err, checking, refresh: refreshSetup };
}

async function postJson<T>(url: string, body: unknown, method = "POST"): Promise<T> {
  const res = await fetch(url, { method, headers: { "Content-Type": "application/json" }, body: JSON.stringify(body ?? {}) });
  const json = (await res.json().catch(() => ({}))) as T & { error?: string };
  if (!res.ok) throw Object.assign(new Error(json.error ?? `HTTP ${res.status}`), { body: json });
  return json;
}

/** The cheap first-run question (no Ollama, no database), for the redirect on an empty address. */
export async function fetchSetupState(): Promise<SetupStateResponse | null> {
  try {
    const res = await fetch("/setup/state");
    return res.ok ? ((await res.json()) as SetupStateResponse) : null;
  } catch {
    return null;
  }
}

export type StateAction = "start" | "finish" | "dismiss" | "skip" | "unskip" | "complete";

export async function setSetupState(action: StateAction, extra: { step?: SetupStepId; as?: "new" | "restored" } = {}): Promise<SetupState> {
  const res = await postJson<SetupStateResponse>("/setup/state", { action, ...extra }, "PUT");
  if (overview) {
    overview = { ...overview, state: res.state, first_run: res.first_run };
    emit();
  }
  return res.state;
}

/** Start Ollama, Use it (Copilot, Claude). Resolves to the server's answer; refreshes the checks either way. */
export async function runSetupAction(action: SetupAction): Promise<{ started?: boolean; error?: string; details?: string }> {
  try {
    return await postJson(`/setup/actions/${action}`, {});
  } catch (err) {
    const body = (err as { body?: { error?: string; details?: string } }).body;
    return { error: body?.error ?? (err instanceof Error ? err.message : String(err)), details: body?.details };
  } finally {
    void refreshSetup();
  }
}

export async function chooseDownloadedModel(model: string, as: "chat" | "decision"): Promise<void> {
  try {
    await postJson("/setup/actions/use-model", { model, as });
  } finally {
    void refreshSetup();
  }
}

/**
 * The starter kits for the role picked on the page, before it is saved (the overview's are the saved role's). Starts
 * from `fallback` and follows `role` a moment after it stops changing.
 */
export function useKitOffers(role: string, fallback: KitOffer[]): KitOffer[] {
  const [offers, setOffers] = useState<{ role: string; kits: KitOffer[] } | null>(null);
  useEffect(() => {
    let live = true;
    const timer = window.setTimeout(() => {
      fetch(`/setup/kits?role=${encodeURIComponent(role)}`)
        .then((r) => (r.ok ? (r.json() as Promise<{ kits: KitOffer[] }>) : null))
        .then((body) => {
          if (live && body) setOffers({ role, kits: body.kits });
        })
        .catch(() => {});
    }, 200);
    return () => {
      live = false;
      window.clearTimeout(timer);
    };
  }, [role, fallback]);
  return offers?.role === role ? offers.kits : fallback;
}

export async function applyKits(ids: string[]): Promise<{ results: { id: string; added: string[]; kept: string[]; error?: string }[] }> {
  try {
    return await postJson("/setup/kits", { ids });
  } finally {
    void refreshSetup();
  }
}

// --- Downloads ---------------------------------------------------------------

const pulls = new Map<string, PullJob>();
const streams = new Map<string, EventSource>();
let pullsVersion = 0;
const bumpPulls = () => {
  pullsVersion++;
  emit();
};

function follow(model: string) {
  if (streams.has(model) || typeof EventSource === "undefined") return;
  const source = new EventSource(`/setup/pull/${encodeURIComponent(model)}/events`);
  streams.set(model, source);
  source.onmessage = (e) => {
    try {
      const job = JSON.parse(e.data) as PullJob;
      pulls.set(model, job);
      bumpPulls();
      if (job.endedAt) {
        source.close();
        streams.delete(model);
        // A finished download changes the checks (and the models lists everywhere).
        if (job.phase === "done") void refreshSetup();
      }
    } catch {
      // A malformed frame: wait for the next.
    }
  };
  source.onerror = () => {
    // The server went away (a restart): stop following; the next overview says where the job is.
    source.close();
    streams.delete(model);
  };
}

/** Jobs the overview lists that are still going get a stream; finished ones are kept as they are. */
function mergeStreams() {
  for (const job of overview?.pulls ?? []) {
    const known = pulls.get(job.model);
    if (!known || known.startedAt <= job.startedAt) pulls.set(job.model, job);
    if (!job.endedAt) follow(job.model);
  }
  bumpPulls();
}

export async function startPull(model: string): Promise<void> {
  const res = await postJson<{ job: PullJob }>("/setup/pull", { model });
  pulls.set(model, res.job);
  bumpPulls();
  follow(model);
}

export async function cancelPull(model: string): Promise<void> {
  const res = await postJson<{ job: PullJob }>(`/setup/pull/${encodeURIComponent(model)}/cancel`, {});
  pulls.set(model, res.job);
  bumpPulls();
}

/** Every download this tab knows of, by model. */
export function usePulls(): Map<string, PullJob> {
  useSyncExternalStore(subscribe, () => pullsVersion);
  return pulls;
}

/** A copy button's state: "Copied" for 1.5 s. */
export function useCopied(): [boolean, (text: string) => void] {
  const [copied, setCopied] = useState(false);
  const timer = useRef<number>();
  useEffect(() => () => window.clearTimeout(timer.current), []);
  const copy = useCallback((text: string) => {
    void navigator.clipboard?.writeText(text).catch(() => {});
    setCopied(true);
    window.clearTimeout(timer.current);
    timer.current = window.setTimeout(() => setCopied(false), 1500);
  }, []);
  return [copied, copy];
}

/** The pending first message "Start chatting" leaves for the app (App.tsx sends it once a new chat is open). */
export const FIRST_MESSAGE_KEY = "rye.first-message";
