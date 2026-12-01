import { useCallback, useEffect, useState } from "react";
import type { ChangesSince, DiffFile, DiffStat, SnapshotRef } from "@rye/shared";
import { codeApi } from "../../utils/codeApi";

/** What one turn changed: the files between where it started and its snapshot. */
export interface TurnChange {
  turn: number;
  /** Where the turn's changes start: the snapshot before it (skipping undone turns), or the base. */
  since: ChangesSince;
  /** The turn was undone: the workspace went back to `since`. */
  undone: boolean;
  files: DiffFile[];
  stat: DiffStat;
}

export interface TurnChangesState {
  /** By turn number; only turns whose run has ended (they have a snapshot). */
  turns: Map<number, TurnChange>;
  snapshots: SnapshotRef[];
  /** Where the latest turn's changes start ("This turn" in the Changes tab). */
  current: ChangesSince;
  /** The session's latest turn (user messages so far). */
  latestTurn: number;
  /** False until the first answer. */
  loaded: boolean;
  reload: () => void;
}

// A snapshot never changes, so what a turn changed is read once per page (keyed by the snapshot's commit).
const cache = new Map<string, { files: DiffFile[]; stat: DiffStat }>();

const EMPTY: Omit<TurnChangesState, "reload"> = { turns: new Map(), snapshots: [], current: "base", latestTurn: 0, loaded: false };

/**
 * Every finished turn's own changes, for the summary card under each reply, and where "This turn"
 * starts. Re-read on every state change (`version`); a turn's files are fetched once
 * (`changes?since=<its start>&until=turn-<n>`), all together, so the cards appear at once.
 */
export function useTurnChanges(sessionId: string | undefined, version: number, archived: boolean): TurnChangesState {
  const [state, setState] = useState<Omit<TurnChangesState, "reload"> & { id?: string }>(EMPTY);
  const [nonce, setNonce] = useState(0);

  useEffect(() => {
    // An archived session has no workspace to compare in.
    if (!sessionId || archived) return;
    const ctrl = new AbortController();
    (async () => {
      const { snapshots, current, turn } = await codeApi.snapshots(sessionId, ctrl.signal);
      const turns = new Map<number, TurnChange>();
      await Promise.all(
        snapshots.map(async (s) => {
          const since = s.since ?? "base";
          const key = `${sessionId}|${s.sha}|${since}`;
          let hit = cache.get(key);
          if (!hit) {
            const res = await codeApi.changes(sessionId, since, ctrl.signal, `turn-${s.turn}`);
            hit = { files: res.files, stat: res.stat };
            cache.set(key, hit);
          }
          turns.set(s.turn, { turn: s.turn, since, undone: s.undone === true, ...hit });
        }),
      );
      if (!ctrl.signal.aborted) setState({ id: sessionId, turns, snapshots, current: current ?? "base", latestTurn: turn ?? 0, loaded: true });
    })().catch(() => {
      // Keep what was shown; the next state change reads again. With nothing shown yet, "This turn"
      // falls back to the base rather than waiting for an answer that didn't come.
      if (!ctrl.signal.aborted) setState((prev) => (prev.id === sessionId ? prev : { ...EMPTY, id: sessionId, loaded: true }));
    });
    return () => ctrl.abort();
  }, [sessionId, version, nonce, archived]);

  const reload = useCallback(() => setNonce((n) => n + 1), []);
  // Another session's turns are never shown for this one while it loads.
  return state.id === sessionId ? { ...state, reload } : { ...EMPTY, reload };
}
