import { useCallback, useEffect, useState } from "react";
import { useSyncRefresh } from "../../utils/sync";

/** What `GET /agents/journal?owner=` answers (journal/service.ts `JournalStatus`). */
interface JournalStatusData {
  available: boolean;
  on: boolean;
  lines: number;
  summaries: number;
  pending: number;
  running: boolean;
  /** The titles model couldn't be reached: not asked again before this time (epoch ms). Absent from an older server. */
  pausedUntil?: number | null;
}

/**
 * One quiet line under a "Remember recent chats" switch: how many chats the journal holds, how many are still to be
 * written, and Rebuild (its summaries made again from the lines, and its backfill the full 200 chats). `owner` is
 * "rye" or an agent's id. Shows nothing while it is turned off and empty, so an unused journal adds nothing to the page.
 */
export function JournalStatus({ owner, on }: { owner: string; on: boolean }) {
  const [status, setStatus] = useState<JournalStatusData | null>(null);
  const [rebuilding, setRebuilding] = useState(false);

  const load = useCallback(async () => {
    try {
      const res = await fetch(`/agents/journal?owner=${encodeURIComponent(owner)}`);
      if (res.ok) setStatus((await res.json()) as JournalStatusData);
    } catch {
      // The line just doesn't show.
    }
  }, [owner]);

  useEffect(() => {
    void load();
  }, [load, on]);
  useSyncRefresh("agents", load);

  // While the backfill works, check now and then (one request every 10 s, only while this line is on screen).
  const working = Boolean(status && on && (status.pending > 0 || status.running));
  useEffect(() => {
    if (!working) return;
    const t = setInterval(() => void load(), 10_000);
    return () => clearInterval(t);
  }, [working, load]);

  async function rebuild() {
    setRebuilding(true);
    try {
      await fetch("/agents/journal/rebuild", {
        method: "POST",
        headers: { "Content-Type": "application/json" },
        body: JSON.stringify({ owner }),
      });
      await load();
    } finally {
      setRebuilding(false);
    }
  }

  if (!status?.available || (!on && status.lines === 0)) return null;
  const chats = `${status.lines.toLocaleString()} chat${status.lines === 1 ? "" : "s"} remembered`;
  const pending = on && status.pending > 0 ? ` · ${status.pending.toLocaleString()} to write` : "";
  const paused = on && status.pausedUntil ? " · waiting for the titles model" : "";
  return (
    <div className="journal-status">
      <span
        className="journal-status-text"
        title={on && status.pausedUntil ? "The titles model couldn't be reached. Rye will try again soon." : undefined}
      >
        {chats}
        {pending}
        {paused}
        {!on && status.lines > 0 ? " · kept, not used while off" : ""}
      </span>
      {status.lines > 0 && (
        <button
          type="button"
          className="btn btn--ghost btn--sm"
          onClick={() => void rebuild()}
          disabled={rebuilding}
          title="Write the summaries again and go back over your last 200 chats"
        >
          {rebuilding ? "Rebuilding…" : "Rebuild"}
        </button>
      )}
    </div>
  );
}
