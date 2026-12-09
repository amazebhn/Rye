import { useCallback, useEffect, useRef, useState } from "react";

/** One connection's check (`GET /status`): a model provider, a database, AWS, Jira, Git. */
export interface ConnectorStatus {
  name: string;
  ok: boolean;
  error?: string;
  /** False when nothing is set up for it: grey, not a failure. */
  configured?: boolean;
}

export type ConnectorState = "ok" | "failing" | "off";

export function connectorState(s: ConnectorStatus): ConnectorState {
  if (s.ok) return "ok";
  return s.configured === false ? "off" : "failing";
}

/** "3 working · 1 failing · 1 not set up": what the ring says, for its label and the menu. */
export function connectorSummary(statuses: readonly ConnectorStatus[]): string {
  const count = { ok: 0, failing: 0, off: 0 };
  for (const s of statuses) count[connectorState(s)]++;
  const parts = [
    count.ok ? `${count.ok} working` : "",
    count.failing ? `${count.failing} failing` : "",
    count.off ? `${count.off} not set up` : "",
  ].filter(Boolean);
  return parts.join(" · ") || "No connections";
}

const POLL_MS = 30_000;

/**
 * The connections of one environment, checked when it is first shown, every 30 s while the tab is visible, when the tab
 * is shown again, and on demand (opening the details). Each environment is checked on its own (`/status?env=`), so the
 * chat header shows the chat's, not the global default's.
 */
export function useConnectorStatus(envKey: string | undefined): {
  statuses: ConnectorStatus[] | null;
  error: string | null;
  checkedAt: number | null;
  checking: boolean;
  refresh: () => void;
} {
  const [statuses, setStatuses] = useState<ConnectorStatus[] | null>(null);
  const [error, setError] = useState<string | null>(null);
  const [checkedAt, setCheckedAt] = useState<number | null>(null);
  const [checking, setChecking] = useState(false);
  const seq = useRef(0);

  const refresh = useCallback(() => {
    const mine = ++seq.current;
    setChecking(true);
    const url = envKey ? `/status?env=${encodeURIComponent(envKey)}` : "/status";
    fetch(url)
      .then(async (res) => {
        if (!res.ok) throw new Error(`HTTP ${res.status}`);
        return (await res.json()) as ConnectorStatus[];
      })
      .then((list) => {
        if (mine !== seq.current) return;
        setStatuses(Array.isArray(list) ? list : []);
        setError(null);
        setCheckedAt(Date.now());
      })
      .catch((err: unknown) => {
        if (mine !== seq.current) return;
        setError(err instanceof Error ? err.message : String(err));
      })
      .finally(() => {
        if (mine === seq.current) setChecking(false);
      });
  }, [envKey]);

  useEffect(() => {
    // Another environment's results aren't this one's: start from nothing rather than show them.
    setStatuses(null);
    setCheckedAt(null);
    refresh();
    const timer = setInterval(() => {
      if (document.visibilityState === "visible") refresh();
    }, POLL_MS);
    // Coming back to the tab checks again, at most every 10 s (each check pings every database).
    let lastShown = Date.now();
    const onVisible = () => {
      if (document.visibilityState !== "visible" || Date.now() - lastShown < 10_000) return;
      lastShown = Date.now();
      refresh();
    };
    document.addEventListener("visibilitychange", onVisible);
    return () => {
      seq.current++;
      clearInterval(timer);
      document.removeEventListener("visibilitychange", onVisible);
    };
  }, [refresh]);

  return { statuses, error, checkedAt, checking, refresh };
}
