/**
 * The order transcriptions run in (speech/routes.ts): one at a time, and interim ("partial") passes never hold up a
 * final one. Voice mode and dictation send the audio so far every second or so while the user talks, marked
 * `?partial=1`, to show words as they're said; the final pass, on the whole recording, is the one that counts.
 *
 * - A partial that hasn't started is dropped (answered null, "skipped") when a newer partial or any final arrives.
 * - So a final waits at most for the one job already running.
 */

interface Waiting {
  partial: boolean;
  run: () => Promise<unknown>;
  resolve: (value: unknown) => void;
  reject: (err: unknown) => void;
}

export interface TranscriptionQueue {
  /** Runs `job` in turn; resolves null when it was a partial dropped before it started. */
  submit: <T>(partial: boolean, job: () => Promise<T>) => Promise<T | null>;
}

export function transcriptionQueue(): TranscriptionQueue {
  let running = false;
  const waiting: Waiting[] = [];

  const pump = () => {
    if (running) return;
    const next = waiting.shift();
    if (!next) return;
    running = true;
    void next
      .run()
      .then(next.resolve, next.reject)
      .finally(() => {
        running = false;
        pump();
      });
  };

  return {
    submit: <T>(partial: boolean, job: () => Promise<T>) =>
      new Promise<T | null>((resolve, reject) => {
        // Whatever arrives now is newer than a partial still waiting: that one's words would be out of date.
        for (let i = waiting.length - 1; i >= 0; i--) {
          if (!waiting[i].partial) continue;
          const [dropped] = waiting.splice(i, 1);
          dropped.resolve(null);
        }
        waiting.push({ partial, run: job, resolve: resolve as (value: unknown) => void, reject });
        pump();
      }),
  };
}
