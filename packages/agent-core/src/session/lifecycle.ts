/**
 * In-process deletion tombstones coordinate active agent runs with HTTP
 * deletion. Session ids are UUIDs, so a deleted id is never intentionally
 * reused during the lifetime of this process.
 */
const deletedSessions = new Set<string>();

export function markSessionDeleted(sessionId: string): void {
  deletedSessions.add(sessionId);
}

export function isSessionDeleted(sessionId: string): boolean {
  return deletedSessions.has(sessionId);
}

/**
 * Sessions an agent run is working in right now (`runAgent` marks its own for as long as it runs), so work
 * that rewrites a session file from outside a run (PII mode's "protect existing chats", pii/migrate.ts) can
 * leave a chat alone while its run holds the history in memory and will save it again.
 */
const runningSessions = new Map<string, number>();

/** Marks a session as being run in; call the returned function when the run ends. */
export function markSessionRunning(sessionId: string): () => void {
  runningSessions.set(sessionId, (runningSessions.get(sessionId) ?? 0) + 1);
  let released = false;
  return () => {
    if (released) return;
    released = true;
    const left = (runningSessions.get(sessionId) ?? 1) - 1;
    if (left > 0) runningSessions.set(sessionId, left);
    else runningSessions.delete(sessionId);
  };
}

export function isSessionRunning(sessionId: string): boolean {
  return runningSessions.has(sessionId);
}
