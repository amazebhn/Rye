import { useCallback, useEffect, useState } from "react";
import { piiTypeNoun, type PiiChatRef, type PiiChatSkipReason, type PiiProtectStatus, type PiiScanChat, type PiiScanReport } from "@rye/shared";
import { piiProtectStatus, scanPiiChats, startPiiProtect } from "../../utils/pii";
import { openAppPath } from "../../utils/routes";

// Settings → Privacy, "Chats from before PII mode" (pii/migrate.ts on the server). A chat saved while PII mode was off
// keeps real values in its stored history and in its logged tool calls, which a model can read back. Scan reads them
// and changes nothing; Protect masks them on the server, one chat at a time, and this follows it. Nothing here ever
// holds a value: the server answers with counts, types, chat ids and titles.

const SHOWN = 8;
const POLL_MS = 1000;

const count = (n: number, noun: string) => `${n.toLocaleString()} ${noun}${n === 1 ? "" : "s"}`;

/** "88 email, 12 phone" */
function typeList(types: Record<string, number>): string {
  return Object.entries(types)
    .filter(([, n]) => n > 0)
    .sort((a, b) => b[1] - a[1] || a[0].localeCompare(b[0]))
    .map(([type, n]) => `${n.toLocaleString()} ${piiTypeNoun(type)}`)
    .join(", ");
}

function foundLine(report: PiiScanReport): string {
  const { chats, events, types } = report.totals;
  if (chats === 0) {
    return report.clean > 0
      ? `Nothing to protect: no chat in PII mode holds personal data a model could read back.`
      : "No chats in PII mode have anything stored yet.";
  }
  const who = events > 0 ? `${count(chats, "chat")} and ${count(events, "tool call")} hold` : `${count(chats, "chat")} ${chats === 1 ? "holds" : "hold"}`;
  return `${who} personal data the model could read back (${typeList(types)}).`;
}

/** Where a chat's values are: "in its history and 4 tool calls". */
function whereLine(chat: Pick<PiiScanChat, "inHistory" | "events">): string {
  if (chat.inHistory && chat.events > 0) return `in its history and ${count(chat.events, "tool call")}`;
  if (chat.inHistory) return "in its history";
  return `in ${count(chat.events, "tool call")}`;
}

const SKIP_WORDS: Record<PiiChatSkipReason, (n: number) => string> = {
  off: (n) => `${count(n, "chat")} not in PII mode`,
  code: (n) => `${count(n, "code session")}, which ${n === 1 ? "is" : "are"} never in PII mode`,
  running: (n) => `${count(n, "chat")} Rye was working in`,
};

function skippedLine(skipped: Array<PiiChatRef & { reason: PiiChatSkipReason }>): string {
  const by = new Map<PiiChatSkipReason, number>();
  for (const s of skipped) by.set(s.reason, (by.get(s.reason) ?? 0) + 1);
  return (["off", "code", "running"] as const).filter((r) => by.has(r)).map((r) => SKIP_WORDS[r](by.get(r)!)).join(", ");
}

function protectLine(status: PiiProtectStatus): string {
  const done = status.protected.length;
  const events = status.protected.reduce((n, c) => n + c.events, 0);
  const head =
    done === 0
      ? "No chat needed protecting."
      : `Protected ${count(done, "chat")}${events > 0 ? ` and ${count(events, "tool call")}` : ""}. Their values are tokens now wherever a model can read them.`;
  const skipped = status.skipped.length > 0 ? ` Left out: ${skippedLine(status.skipped)}.` : "";
  const failed = status.failed.length > 0 ? ` ${count(status.failed.length, "chat")} couldn't be protected, below.` : "";
  return `${head}${skipped}${failed}`;
}

const openChat = (chatId: string) => openAppPath(`/c/${encodeURIComponent(chatId)}`);

export default function PiiExistingChats({ disabled }: { disabled: boolean }) {
  const [report, setReport] = useState<PiiScanReport | null>(null);
  const [scanning, setScanning] = useState(false);
  const [status, setStatus] = useState<PiiProtectStatus | null>(null);
  const [error, setError] = useState<string | null>(null);
  const [showAll, setShowAll] = useState(false);
  const running = status?.state === "running";

  // A pass may be going already (started in another tab), or have ended: show where it stands.
  useEffect(() => {
    piiProtectStatus().then(setStatus).catch(() => undefined);
  }, []);

  useEffect(() => {
    if (!running) return;
    const timer = window.setInterval(() => {
      piiProtectStatus()
        .then((next) => {
          setStatus(next);
          // What the scan found is out of date once the pass has been through it.
          if (next.state !== "running") setReport(null);
        })
        .catch(() => undefined);
    }, POLL_MS);
    return () => window.clearInterval(timer);
  }, [running]);

  const scan = useCallback(async () => {
    setScanning(true);
    setError(null);
    try {
      setReport(await scanPiiChats());
      setShowAll(false);
    } catch (err) {
      setError(err instanceof Error ? err.message : String(err));
    } finally {
      setScanning(false);
    }
  }, []);

  async function protect() {
    setError(null);
    try {
      setStatus(await startPiiProtect());
    } catch (err) {
      setError(err instanceof Error ? err.message : String(err));
    }
  }

  const named = report?.chats.filter((c): c is PiiScanChat & { chatId: string } => c.chatId !== null) ?? [];
  const others = report?.chats.filter((c) => c.chatId === null) ?? [];
  const shown = showAll ? named : named.slice(0, SHOWN);
  const canProtect = !disabled && !running && !scanning && (report?.totals.chats ?? 0) > 0;

  return (
    <section className="settings-section" aria-labelledby="settings-privacy-existing-title">
      <div className="settings-section-head">
        <h3 className="settings-section-title" id="settings-privacy-existing-title">Chats from before PII mode</h3>
        <p className="settings-section-desc">
          A chat saved while PII mode was off keeps real values in two places a model can read: the history sent with each new
          message, and its tool calls, which the history tools search from any chat. Protecting them swaps those values for
          tokens, as PII mode does for new messages. What you read in each chat stays as it is.
        </p>
      </div>
      <div className="settings-task-list">
        <div className="settings-task">
          <div className="settings-task-text">
            <span className="settings-task-name">Look for personal data</span>
            <span className="settings-task-desc" role="status">
              {report ? foundLine(report) : "Reads every chat that is in PII mode now. Nothing is changed or sent anywhere."}
            </span>
          </div>
          <button type="button" className="settings-reset settings-pii-action" disabled={disabled || scanning || running} onClick={() => void scan()}>
            {scanning ? "Scanning…" : report ? "Scan again" : "Scan"}
          </button>
        </div>
        <div className="settings-task">
          <div className="settings-task-text">
            <span className="settings-task-name">Protect them</span>
            {running && status ? (
              <div className="settings-folders-progress" role="status">
                <progress value={status.done} max={Math.max(status.total, 1)} aria-label="Protecting chats" />
                <span>{status.total > 0 ? `Protecting ${Math.min(status.done + 1, status.total)} of ${status.total}…` : "Looking for chats…"}</span>
              </div>
            ) : (
              <span className="settings-task-desc" role="status">
                {status?.state === "done" && !report
                  ? protectLine(status)
                  : "Each chat is checked first: if its values wouldn't come back exactly as they were, it is left alone. Chats Rye is working in are skipped. Nothing is sent to a model."}
              </span>
            )}
          </div>
          <button type="button" className="settings-reset settings-pii-action" disabled={!canProtect} onClick={() => void protect()}>
            {running ? "Protecting…" : "Protect them"}
          </button>
        </div>
      </div>

      {report && report.chats.length > 0 && (
        <ul className="settings-task-list settings-pii-chats" aria-label="Chats with personal data in clear text">
          {shown.map((c) => (
            <li className="settings-task settings-pii-chat" key={c.chatId}>
              <button type="button" className="settings-pii-chat-title" title={`Open “${c.title}”`} onClick={() => openChat(c.chatId)}>
                {c.title}
              </button>
              <span className="settings-pii-chat-meta">
                {typeList(c.types)} · {whereLine(c)}
              </span>
            </li>
          ))}
          {named.length > SHOWN && (
            <li className="settings-task settings-pii-chat">
              <button type="button" className="settings-pii-chat-more" onClick={() => setShowAll((v) => !v)}>
                {showAll ? "Show fewer" : `Show all ${named.length}`}
              </button>
            </li>
          )}
          {others.length > 0 && (
            <li className="settings-task settings-pii-chat">
              <span className="settings-pii-chat-title is-static">
                {count(others.length, "other conversation")} not in your chat list
              </span>
              <span className="settings-pii-chat-meta">
                {typeList(others.reduce<Record<string, number>>((all, c) => {
                  for (const [t, n] of Object.entries(c.types)) all[t] = (all[t] ?? 0) + n;
                  return all;
                }, {}))}
              </span>
            </li>
          )}
        </ul>
      )}

      {status?.state === "done" && !report && status.failed.length > 0 && (
        <ul className="settings-task-list settings-pii-chats" aria-label="Chats left as they were">
          {status.failed.map((c, i) => (
            <li className="settings-task settings-pii-chat is-stacked" key={c.chatId ?? `other-${i}`}>
              {c.chatId ? (
                <button type="button" className="settings-pii-chat-title" onClick={() => openChat(c.chatId!)}>{c.title}</button>
              ) : (
                <span className="settings-pii-chat-title is-static">{c.title}</span>
              )}
              <span className="settings-task-desc">{c.reason}</span>
            </li>
          ))}
        </ul>
      )}

      {report && report.skipped.length > 0 && (
        <p className="settings-list-foot">
          Left out: {skippedLine(report.skipped)}. A chat's own switch is in its ⋯ menu.
        </p>
      )}
      {error && <p className="settings-decision-status is-missing" role="alert">{error}</p>}
    </section>
  );
}
