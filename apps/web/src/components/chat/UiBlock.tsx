import React from "react";
import { MessageSquarePlus } from "lucide-react";
import { fillRows, parseUiSpec, tileText, wideOnTwoColumns, type UiTile } from "../../utils/uiSpec";
import { addContextToChat, quoteRef } from "../../utils/contextRefs";
import { useArtifactsPanel } from "../artifacts/ArtifactsPanelContext";

/**
 * A ```ui block in a reply: a bento of tiles (headline numbers, a before → after, milestones, dated events, findings,
 * a caveat, a small table) drawn by Rye's own components. One block split by hairline rules, like the report kit and the app's
 * lists (the user picked this over separate soft tiles); status colour only on deltas, bars, end points and a
 * caveat's first words. Each tile but a caveat offers "Ask about this", which adds the tile to the composer as a quote.
 */

/** `**bold**` and `code` inside a tile's text; nothing else is markup. */
function inline(text: string): React.ReactNode[] {
  return text.split(/(\*\*[^*]+\*\*|`[^`]+`)/g).map((part, i) => {
    if (part.startsWith("**") && part.endsWith("**") && part.length > 4) return <strong key={i}>{part.slice(2, -2)}</strong>;
    if (part.startsWith("`") && part.endsWith("`") && part.length > 2) return <code key={i}>{part.slice(1, -1)}</code>;
    return <React.Fragment key={i}>{part}</React.Fragment>;
  });
}

function Bars({ values, status }: { values: number[]; status: string }) {
  const max = Math.max(...values.map(Math.abs)) || 1;
  // The last few bars carry the status: the part the headline is about.
  const hot = values.length > 6 ? 3 : 1;
  return (
    <div className="ui-bars" aria-hidden="true">
      {values.map((v, i) => (
        <i key={i} className={i >= values.length - hot ? `is-${status}` : undefined} style={{ height: `${Math.max(6, (Math.abs(v) / max) * 100)}%` }} />
      ))}
    </div>
  );
}

function SourceLink({ id }: { id: string }) {
  const panel = useArtifactsPanel();
  if (!panel) return <span className="ui-source">From {id}</span>;
  return (
    <span className="ui-source">
      From{" "}
      <button type="button" onClick={() => panel.openResult(id)}>
        {id}
      </button>
    </span>
  );
}

function TileBody({ tile }: { tile: UiTile }) {
  switch (tile.type) {
    case "highlight":
      return (
        <>
          <span className="ui-label">{tile.label}</span>
          <span className="ui-value">{tile.value}</span>
          {tile.delta && <span className={`ui-delta is-${tile.status}`}>{tile.delta}</span>}
          {tile.bars ? <Bars values={tile.bars} status={tile.status} /> : tile.note && <span className="ui-note">{inline(tile.note)}</span>}
        </>
      );
    case "route":
      return (
        <>
          {tile.label && <span className="ui-label">{tile.label}</span>}
          <div className="ui-route">
            <span className="ui-route-end">
              <span className="ui-value">{tile.from.value}</span>
              {tile.from.label && <span className="ui-note">{tile.from.label}</span>}
            </span>
            <svg viewBox="0 0 200 34" preserveAspectRatio="none" aria-hidden="true">
              <path className="ui-route-arc" d="M8 28 Q100 -6 192 28" vectorEffect="non-scaling-stroke" />
              <circle className="ui-route-dot" cx="8" cy="28" r="4" />
              <circle className={`ui-route-dot is-end is-${tile.status}`} cx="192" cy="28" r="4" />
            </svg>
            <span className="ui-route-end is-to">
              <span className="ui-value">{tile.to.value}</span>
              {tile.to.label && <span className="ui-note">{tile.to.label}</span>}
            </span>
          </div>
        </>
      );
    case "steps":
      return (
        <>
          {tile.title && <span className="ui-title">{tile.title}</span>}
          <ol className="ui-steps">
            {tile.items.map((it, i) => (
              <li key={i} className={it.done ? "is-done" : undefined}>
                <span className="ui-step-dot" aria-hidden="true" />
                <span>
                  {inline(it.text)}
                  {!it.done && <span className="attach-sr-only"> (not done)</span>}
                </span>
              </li>
            ))}
          </ol>
        </>
      );
    case "timeline":
      // When on the left in a fixed column, a rail of small solid dots, then what happened: unlike steps, nothing
      // here is done or not, and only an event given a tone has a coloured dot.
      return (
        <>
          {tile.title && <span className="ui-title">{tile.title}</span>}
          <ol className="ui-timeline">
            {tile.events.map((ev, i) => (
              <li key={i}>
                <span className="ui-timeline-when">{ev.when}</span>
                <span className={`ui-timeline-dot${ev.tone ? ` is-toned is-${ev.tone}` : ""}`} aria-hidden="true" />
                <span className="ui-timeline-body">
                  <span className="ui-timeline-label">
                    {inline(ev.label)}
                    {ev.tone && ev.tone !== "neutral" && <span className="attach-sr-only"> ({ev.tone})</span>}
                  </span>
                  {ev.detail && <span className="ui-timeline-detail">{inline(ev.detail)}</span>}
                </span>
              </li>
            ))}
          </ol>
        </>
      );
    case "finding":
      return (
        <>
          <span className="ui-title">{inline(tile.title)}</span>
          <span className="ui-text">{inline(tile.text)}</span>
          {tile.source && <SourceLink id={tile.source} />}
        </>
      );
    case "callout":
      return (
        <span className="ui-text">
          {tile.lead && <span className={`ui-lead is-${tile.tone}`}>{inline(tile.lead)} </span>}
          {inline(tile.text)}
        </span>
      );
    case "table":
      return (
        <>
          {tile.title && <span className="ui-title">{tile.title}</span>}
          <div className="ui-table-wrap">
            <table className="ui-table">
              <thead>
                <tr>{tile.columns.map((c, i) => <th key={i}>{c}</th>)}</tr>
              </thead>
              <tbody>
                {tile.rows.map((r, i) => (
                  <tr key={i}>{r.map((cell, j) => <td key={j} className={/^[−\-+]?[\d.,]+\s*[%kKmMbB$€£]?$|^[$€£][\d.,]+[kKmMbB]?$/.test(cell) ? "is-num" : undefined}>{cell}</td>)}</tr>
                ))}
              </tbody>
            </table>
          </div>
          {tile.source && <SourceLink id={tile.source} />}
        </>
      );
  }
}

export default function UiBlock({ source }: { source: string }) {
  const parsed = parseUiSpec(source);
  if (!parsed.ok) {
    if (parsed.incomplete) return <div className="ui-block-pending">Drawing summary…</div>;
    return (
      <div className="ui-block-failed">
        <div className="chart-block-note">Couldn't draw this summary. {parsed.error}</div>
        <pre><code>{source}</code></pre>
      </div>
    );
  }
  const { tiles, dropped } = parsed.spec;
  // Full rows at three columns and at two (a narrow reply), where milestones, timelines, tables and before → after
  // need the width.
  const spans = tiles.map((t) => t.span);
  const s3 = fillRows(spans, 3);
  const s2 = fillRows(spans, 2, tiles.map(wideOnTwoColumns));
  return (
    <div className="ui-block">
      <div className="ui-bento">
        {tiles.map((t, i) => (
          <section key={i} className={`ui-tile ui-tile--${t.type}`} style={{ "--ui-s3": s3[i], "--ui-s2": s2[i] } as React.CSSProperties}>
            <TileBody tile={t} />
            {t.type !== "callout" && (
              <button
                type="button"
                className="ui-ask"
                aria-label="Ask about this"
                title="Ask about this"
                onClick={() => addContextToChat(quoteRef(tileText(t), { kind: "message", label: "Rye's summary" }))}
              >
                <MessageSquarePlus size={13} aria-hidden="true" />
              </button>
            )}
          </section>
        ))}
      </div>
      {dropped.length > 0 && (
        <div className="ui-block-dropped">
          {dropped.length === 1 ? "One tile couldn't be drawn" : `${dropped.length} tiles couldn't be drawn`}: {dropped.join("; ")}.
        </div>
      )}
    </div>
  );
}
