import React from "react";
import { FileRow } from "./ChangesView";
import Stat from "./Stat";
import type { TurnChange } from "./useTurnChanges";

/** Files listed on a card before the rest are left to Review. */
const MAX_ROWS = 8;

interface Props {
  /** What the turn changed. Without it (or with no files) there is no card. */
  change?: TurnChange;
  /** The session's latest turn: the card says "this turn" and may offer Undo turn. */
  latest?: boolean;
  /** Opens the Changes tab on this turn's changes. */
  onReview: () => void;
  /** Opens the Changes tab on one of its files. */
  onOpenFile?: (path: string) => void;
  /** Undo turn (asks first); given only on the latest turn's card while nothing runs. */
  onUndo?: () => void;
}

/**
 * Under a code chat's reply, for a turn that changed files: "2 files changed +4 −2 · this turn", the
 * files (status, name, review flag, ± counts; a click opens that file in Changes), Review, and on the
 * latest turn Undo turn. A turn that was undone keeps its card, marked so, since its snapshot still
 * holds what it did. The card is drawn whole once its files are known, so it never grows in place.
 */
export default function ChangesSummaryCard({ change, latest = false, onReview, onOpenFile, onUndo }: Props) {
  if (!change || change.files.length === 0) return null;
  const { files, stat, undone, turn } = change;
  const title = `${stat.files} file${stat.files === 1 ? "" : "s"} changed`;
  const shown = files.slice(0, MAX_ROWS);
  return (
    <section className={`code-turn-card${undone ? " is-undone" : ""}`} aria-label={`${title} in turn ${turn}${undone ? ", undone" : ""}`}>
      <div className="code-turn-head">
        <span className="code-turn-title">{title}</span>
        <span className="code-turn-meta">
          <Stat file={{ ...stat, binary: false }} />
          <span aria-hidden="true">·</span>
          <span>{latest ? "this turn" : `turn ${turn}`}</span>
        </span>
        <span className="code-turn-actions">
          {undone ? (
            <span className="code-turn-undone" title="The files went back to how they were before this turn. Its snapshot is kept.">Undone</span>
          ) : (
            onUndo && (
              <button type="button" className="btn btn--sm btn--ghost" onClick={onUndo} title="Put the files back as they were before this turn">
                Undo turn
              </button>
            )
          )}
          <button type="button" className="code-btn" onClick={onReview} aria-label={`Review: ${title}`}>
            Review
          </button>
        </span>
      </div>
      <ul className="code-file-list code-turn-files">
        {shown.map((f) => (
          <FileRow key={f.path} file={f} flagLabel onOpen={() => (onOpenFile ? onOpenFile(f.path) : onReview())} />
        ))}
        {files.length > shown.length && (
          <li className="code-file-item">
            <button type="button" className="code-file-row code-turn-more" onClick={onReview}>
              and {files.length - shown.length} more
            </button>
          </li>
        )}
      </ul>
    </section>
  );
}
