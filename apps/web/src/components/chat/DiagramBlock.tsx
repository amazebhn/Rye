import React, { useEffect, useId, useRef, useState } from "react";
import { Check, Code2, Copy, Maximize2, Workflow, ZoomIn, ZoomOut } from "lucide-react";
import { useResolvedTheme, type ResolvedTheme } from "../../utils/theme";
import FullscreenFrame from "../shared/FullscreenFrame";

type Mermaid = (typeof import("mermaid"))["default"];

// Mermaid is large, so it is only fetched the first time a reply contains a diagram.
let loading: Promise<Mermaid> | null = null;
let configuredFor: ResolvedTheme | null = null;

/**
 * Waits for the app's UI font. Mermaid sizes every box by measuring its label, so measuring before the web font
 * (Allo) has loaded uses a narrower fallback and the drawn text spills out of its box: "Cancel order" showed as
 * "Cancel", "cancelled" as "cancelle".
 */
async function fontReady(family: string): Promise<void> {
  const first = family.split(",")[0]?.trim();
  if (!first || !document.fonts) return;
  try {
    await Promise.all([document.fonts.load(`13px ${first}`), document.fonts.load(`600 13px ${first}`)]);
    await document.fonts.ready;
  } catch {
    /* draw with whatever is there */
  }
}

/** Mermaid's per-branch scale (mindmap, timeline): every branch one fill, label and edge colour. */
function sectionScale(fill: string, label: string, line: string): Record<string, string> {
  const out: Record<string, string> = {};
  for (let i = 0; i < 12; i++) {
    out[`cScale${i}`] = fill;
    out[`cScalePeer${i}`] = line;
    out[`cScaleLabel${i}`] = label;
    out[`cScaleInv${i}`] = line;
  }
  return out;
}

/**
 * Mermaid, configured for the theme on screen: one look for light and dark, built from the app's tokens (Mermaid's
 * own themes are its blue-grey dark and stock-grey light, unlike anything else in Rye), at the reply's 13px, with
 * rounded nodes, quiet lines and no duplicated participant boxes. Colours are baked into the SVG, so a theme change
 * means a redraw.
 */
function loadMermaid(theme: ResolvedTheme): Promise<Mermaid> {
  loading ??= import("mermaid").then(({ default: mermaid }) => mermaid);
  return loading.then(async (mermaid) => {
    const styles = getComputedStyle(document.documentElement);
    const token = (name: string) => styles.getPropertyValue(name).trim();
    const fontFamily = token("--font-ui") || "sans-serif";
    await fontReady(fontFamily);
    if (configuredFor === theme) return mermaid;
    const fg = token("--main-fg");
    const muted = token("--main-fg-muted");
    const bg = token("--main-bg");
    const surface = token("--main-surface");
    const surfaceAlt = token("--main-surface-alt");
    const border = token("--main-border");
    const accent = token("--main-accent");
    const chart = Array.from({ length: 8 }, (_, i) => token(`--chart-${i + 1}`)).filter(Boolean);
    mermaid.initialize({
      startOnLoad: false,
      // "strict" sanitizes labels and disables click handlers: the diagram source comes from a model.
      securityLevel: "strict",
      // The app's sans font, by name: Mermaid measures labels off-page, where "inherit" resolves to the browser default.
      fontFamily,
      theme: "base",
      themeVariables: {
        darkMode: theme === "dark",
        fontFamily,
        fontSize: "13px",
        background: bg,
        // Nodes: the app's raised surface with a hairline, text in the reply's colour.
        primaryColor: surface,
        primaryTextColor: fg,
        primaryBorderColor: border,
        secondaryColor: surfaceAlt,
        secondaryTextColor: fg,
        secondaryBorderColor: border,
        tertiaryColor: bg,
        tertiaryTextColor: fg,
        tertiaryBorderColor: border,
        mainBkg: surface,
        nodeBorder: border,
        clusterBkg: bg,
        clusterBorder: border,
        titleColor: fg,
        textColor: fg,
        lineColor: muted,
        edgeLabelBackground: bg,
        // Sequence diagrams.
        actorBkg: surface,
        actorBorder: border,
        actorTextColor: fg,
        actorLineColor: border,
        signalColor: muted,
        signalTextColor: fg,
        labelBoxBkgColor: surface,
        labelBoxBorderColor: border,
        labelTextColor: fg,
        loopTextColor: muted,
        activationBkgColor: surfaceAlt,
        activationBorderColor: border,
        // Notes: a soft panel, not Mermaid's near-black box.
        noteBkgColor: surfaceAlt,
        noteTextColor: fg,
        noteBorderColor: border,
        // ER tables: header on the surface, rows on the page's background, ruled (alternating fills read as stripes).
        attributeBackgroundColorOdd: bg,
        attributeBackgroundColorEven: bg,
        // Mermaid 11's names for the same rows.
        rowOdd: bg,
        rowEven: bg,
        // State diagrams: start and end in the accent, the one colour in the drawing.
        specialStateColor: accent,
        innerEndBackground: accent,
        transitionColor: muted,
        transitionLabelColor: muted,
        stateLabelColor: fg,
        compositeBackground: bg,
        compositeTitleBackground: surface,
        // Mindmaps and timelines colour each branch from a scale Mermaid derives from primaryColor, which on a dark
        // theme comes out black, with a black root label. Every branch is a calm node in the reply's text colour.
        ...sectionScale(surfaceAlt, fg, border),
        git0: surface,
        gitBranchLabel0: fg,
        // User journeys: section bands, and each actor in the chart series colours (Mermaid's are lime and sage).
        ...Object.fromEntries(Array.from({ length: 8 }, (_, i) => [`fillType${i}`, surfaceAlt])),
        ...Object.fromEntries(chart.slice(0, 6).map((c, i) => [`actor${i}`, c])),
        // Pie charts: the app's chart series colours in their fixed order, slices split by the page's background.
        ...Object.fromEntries(chart.map((c, i) => [`pie${i + 1}`, c])),
        pieStrokeColor: bg,
        pieStrokeWidth: "2px",
        pieOuterStrokeColor: border,
        pieOuterStrokeWidth: "1px",
        pieTitleTextColor: fg,
        pieTitleTextSize: "14px",
        pieSectionTextColor: bg,
        pieSectionTextSize: "12px",
        pieLegendTextColor: fg,
        pieLegendTextSize: "13px",
        pieOpacity: "1",
      },
      // Rounded corners like the app's cards; edge labels as small chips on the page background.
      themeCSS: [
        ".node rect, .node .label-container, rect.actor, .statediagram-state rect, .er.entityBox { rx: 6px; ry: 6px; }",
        ".edgeLabel, .edgeLabel p { font-size: 12px; color: " + muted + "; }",
        // Lines stop at a label instead of running through it ("pla|ces"): its box is the page's background.
        ".edgeLabel, .edgeLabel p, .labelBkg { background-color: " + bg + " !important; }",
        ".edgeLabel rect, .relationshipLabelBox { fill: " + bg + " !important; opacity: 1 !important; }",
        ".messageText, .loopText, .labelText { font-size: 12.5px !important; }",
        // Sequence diagrams' participants and notes: the reply's size, not Mermaid's 16px.
        "text.actor, text.actor > tspan { font-size: 13px !important; }",
        ".noteText, .noteText > tspan { font-size: 12.5px !important; }",
        ".note { rx: 6px; ry: 6px; }",
        // Mindmap branches are drawn in their section's colour, which is now a node fill: draw them as lines.
        ".mindmap-edges path, path[class*='section-edge'] { stroke: " + muted + " !important; stroke-width: 1.5px !important; }",
        ".mindmap-node .node-bkg, .mindmap-node rect, .mindmap-node circle, .mindmap-node path { stroke: " + border + "; stroke-width: 1px; }",
        // Timelines: the axis and the dashed drops in the diagram's line colour, not a heavy text-coloured bar.
        ".lineWrapper line, line[stroke-dasharray], line[style*='dasharray'] { stroke: " + muted + " !important; stroke-width: 1.5px !important; }",
        "#arrowhead path, marker#arrowhead path { fill: " + muted + " !important; stroke: none; }",
        "line[class^='node-line'] { stroke: " + border + " !important; stroke-width: 1px !important; }",
        // User journeys' axis, and subgraph boxes rounded like nodes.
        "line[marker-end] { stroke: " + muted + " !important; stroke-width: 1.5px !important; }",
        ".cluster rect { rx: 8px; ry: 8px; }",
      ].join("\n"),
      flowchart: { curve: "basis", padding: 12, nodeSpacing: 36, rankSpacing: 44, htmlLabels: true },
      sequence: { mirrorActors: false, actorMargin: 48, boxMargin: 8, messageMargin: 32, noteMargin: 8, actorFontSize: 13, messageFontSize: 13, noteFontSize: 12 },
      er: { fontSize: 12, entityPadding: 12, minEntityWidth: 96 },
      state: { padding: 8 },
    });
    configuredFor = theme;
    return mermaid;
  });
}

type Drawn = { source: string; theme: ResolvedTheme } & ({ svg: string } | { error: string });

/** Copies the diagram's Mermaid source, with a tick for a moment after, like a code block's copy button. */
function CopySourceButton({ source, className }: { source: string; className: string }) {
  const size = 13;
  const [copied, setCopied] = useState(false);
  const timer = useRef<number>();
  useEffect(() => () => window.clearTimeout(timer.current), []);
  const copy = () => {
    void navigator.clipboard.writeText(source).then(() => {
      setCopied(true);
      window.clearTimeout(timer.current);
      timer.current = window.setTimeout(() => setCopied(false), 1500);
    });
  };
  return (
    <button type="button" className={className} onClick={copy} aria-label={copied ? "Copied" : "Copy diagram code"} title={copied ? "Copied" : "Copy code"}>
      {copied ? <Check size={size} aria-hidden="true" /> : <Copy size={size} aria-hidden="true" />}
    </button>
  );
}

const MIN_ZOOM = 0.25;
const MAX_ZOOM = 8;
const ZOOM_STEP = 1.25;
type View = { scale: number; x: number; y: number };
const FIT: View = { scale: 1, x: 0, y: 0 };

/** Zooms by `factor` keeping the point (px, py) of the viewport where it is (the pointer, or the centre). */
export function zoomAt(view: View, factor: number, px: number, py: number): View {
  const scale = Math.min(MAX_ZOOM, Math.max(MIN_ZOOM, view.scale * factor));
  const k = scale / view.scale;
  return { scale, x: px - (px - view.x) * k, y: py - (py - view.y) * k };
}

/**
 * A maximized diagram: the app's one full-screen viewer (tables and artifacts use it too), opening with the
 * drawing fitted whole (100% = fitted). Zoom with the header's − / + (the level between them fits it again),
 * ⌘/Ctrl + scroll or a pinch (toward the pointer), double-click, or the keys + − 0; pan by dragging or scrolling.
 */
function DiagramViewer({ svg, onClose }: { svg: string; onClose: () => void }) {
  const [view, setView] = useState<View>(FIT);
  // A callback ref: FullscreenFrame mounts its children a render after itself, so a plain ref is still empty when
  // this component's effects first run.
  const [viewport, setViewport] = useState<HTMLDivElement | null>(null);
  const viewportRef = useRef<HTMLDivElement | null>(null);
  viewportRef.current = viewport;
  const drag = useRef<{ id: number; x: number; y: number; moved: boolean } | null>(null);

  const centre = () => {
    const r = viewportRef.current?.getBoundingClientRect();
    return r ? { x: r.width / 2, y: r.height / 2 } : { x: 0, y: 0 };
  };
  const zoomBy = (factor: number) => setView((v) => { const c = centre(); return zoomAt(v, factor, c.x, c.y); });

  // Wheel: ⌘/Ctrl or a trackpad pinch (which arrives as ctrl+wheel) zooms; plain scrolling pans. Not passive,
  // so the page itself never zooms.
  useEffect(() => {
    const el = viewport;
    if (!el) return;
    const onWheel = (e: WheelEvent) => {
      e.preventDefault();
      const r = el.getBoundingClientRect();
      const unit = e.deltaMode === 1 ? 16 : 1;
      if (e.ctrlKey || e.metaKey) {
        const factor = Math.exp(-e.deltaY * unit * 0.0035);
        setView((v) => zoomAt(v, factor, e.clientX - r.left, e.clientY - r.top));
      } else {
        setView((v) => ({ ...v, x: v.x - e.deltaX * unit, y: v.y - e.deltaY * unit }));
      }
    };
    el.addEventListener("wheel", onWheel, { passive: false });
    return () => el.removeEventListener("wheel", onWheel);
  }, [viewport]);

  useEffect(() => {
    const onKey = (e: KeyboardEvent) => {
      if (e.metaKey || e.ctrlKey || e.altKey) return;
      const target = e.target as HTMLElement | null;
      if (target?.closest("input, textarea, [contenteditable='true']")) return;
      if (e.key === "+" || e.key === "=") { e.preventDefault(); zoomBy(ZOOM_STEP); }
      else if (e.key === "-" || e.key === "_") { e.preventDefault(); zoomBy(1 / ZOOM_STEP); }
      else if (e.key === "0") { e.preventDefault(); setView(FIT); }
    };
    document.addEventListener("keydown", onKey);
    return () => document.removeEventListener("keydown", onKey);
  }, []);

  const onPointerDown = (e: React.PointerEvent<HTMLDivElement>) => {
    if (e.button !== 0) return;
    drag.current = { id: e.pointerId, x: e.clientX, y: e.clientY, moved: false };
    e.currentTarget.setPointerCapture(e.pointerId);
  };
  const onPointerMove = (e: React.PointerEvent<HTMLDivElement>) => {
    const d = drag.current;
    if (!d || d.id !== e.pointerId) return;
    const dx = e.clientX - d.x;
    const dy = e.clientY - d.y;
    if (!d.moved && Math.hypot(dx, dy) < 3) return;
    d.moved = true;
    d.x = e.clientX;
    d.y = e.clientY;
    setView((v) => ({ ...v, x: v.x + dx, y: v.y + dy }));
  };
  const endDrag = (e: React.PointerEvent<HTMLDivElement>) => {
    if (drag.current?.id === e.pointerId) drag.current = null;
  };
  const onDoubleClick = (e: React.MouseEvent<HTMLDivElement>) => {
    const r = e.currentTarget.getBoundingClientRect();
    const factor = e.shiftKey ? 1 / 2 : 2;
    setView((v) => zoomAt(v, factor, e.clientX - r.left, e.clientY - r.top));
  };

  const percent = Math.round(view.scale * 100);
  const fitted = view.scale === 1 && view.x === 0 && view.y === 0;
  const actions = (
    <div className="diagram-zoom" role="group" aria-label="Zoom">
      <button type="button" className="table-frame-action" aria-label="Zoom out" title="Zoom out (−)" disabled={view.scale <= MIN_ZOOM} onClick={() => zoomBy(1 / ZOOM_STEP)}>
        <ZoomOut size={15} aria-hidden="true" />
      </button>
      <button type="button" className="diagram-zoom-level" aria-label={`Zoom ${percent}%. Fit to window`} title="Fit to window (0)" disabled={fitted} onClick={() => setView(FIT)}>
        {percent}%
      </button>
      <button type="button" className="table-frame-action" aria-label="Zoom in" title="Zoom in (+)" disabled={view.scale >= MAX_ZOOM} onClick={() => zoomBy(ZOOM_STEP)}>
        <ZoomIn size={15} aria-hidden="true" />
      </button>
    </div>
  );

  return (
    <FullscreenFrame title="Diagram" label="Diagram viewer" actions={actions} closeLabel="Close full-screen diagram" onClose={onClose}>
      <div
        ref={setViewport}
        className="diagram-full"
        onPointerDown={onPointerDown}
        onPointerMove={onPointerMove}
        onPointerUp={endDrag}
        onPointerCancel={endDrag}
        onDoubleClick={onDoubleClick}
      >
        <div
          className="diagram-full-canvas"
          style={{ transform: `translate(${view.x}px, ${view.y}px) scale(${view.scale})` }}
          // Mermaid's own sanitized SVG output (securityLevel "strict").
          dangerouslySetInnerHTML={{ __html: svg }}
        />
      </div>
    </FullscreenFrame>
  );
}

/** A diagram the agent writes as a fenced ```mermaid block (flowchart, sequence, ER, state, gantt…). */
export default function DiagramBlock({ source }: { source: string }) {
  const id = `diagram-${useId().replace(/[^a-zA-Z0-9]/g, "")}`;
  const [drawn, setDrawn] = useState<Drawn | null>(null);
  const [view, setView] = useState<"diagram" | "source">("diagram");
  const [full, setFull] = useState(false);
  const theme = useResolvedTheme();

  useEffect(() => {
    let cancelled = false;
    // While a reply streams the source changes on every token; wait for it to hold still.
    const timer = window.setTimeout(() => {
      void (async () => {
        try {
          const mermaid = await loadMermaid(theme);
          // Checked first because render() leaves an error graphic in the page when the source is invalid.
          const valid = await mermaid.parse(source, { suppressErrors: true });
          if (!valid) throw new Error("The diagram source isn't valid Mermaid.");
          const { svg } = await mermaid.render(id, source);
          if (!cancelled) setDrawn({ source, theme, svg });
        } catch (err) {
          if (!cancelled) setDrawn({ source, theme, error: err instanceof Error ? err.message : String(err) });
        }
      })();
    }, 250);
    return () => {
      cancelled = true;
      window.clearTimeout(timer);
    };
  }, [id, source, theme]);

  const current = drawn?.source === source && drawn.theme === theme ? drawn : null;
  // Keep the last good drawing on screen while newer source is being checked.
  const svg = drawn && "svg" in drawn ? drawn.svg : null;
  const failed = current && "error" in current ? current.error : null;

  return (
    <figure className="chart-block diagram-block">
      <figcaption className="chart-block-head">
        <span className="chart-block-title">Diagram</span>
        <span className="chart-block-actions">
          <span className="chart-block-toggle" role="group" aria-label="View">
            <button type="button" className={view === "diagram" ? "is-active" : ""} aria-pressed={view === "diagram"} aria-label="Diagram" title="Diagram" onClick={() => setView("diagram")}>
              <Workflow size={13} aria-hidden="true" />
            </button>
            <button type="button" className={view === "source" ? "is-active" : ""} aria-pressed={view === "source"} aria-label="Source" title="Source" onClick={() => setView("source")}>
              <Code2 size={13} aria-hidden="true" />
            </button>
          </span>
          {/* One slot: Copy in the code view, Maximize (which shows the drawing) in the diagram view. */}
          {view === "source" || (failed && !svg) ? (
            <CopySourceButton source={source} className="chart-block-max" />
          ) : svg && (
            <button type="button" className="chart-block-max" aria-label="Maximize diagram" title="Maximize" onClick={() => setFull(true)}>
              <Maximize2 size={13} aria-hidden="true" />
            </button>
          )}
        </span>
      </figcaption>
      {full && svg && <DiagramViewer svg={svg} onClose={() => setFull(false)} />}
      {view === "source" ? (
        <pre><code>{source}</code></pre>
      ) : failed && !svg ? (
        <>
          <div className="chart-block-note">Couldn't draw this diagram. {failed}</div>
          <pre><code>{source}</code></pre>
        </>
      ) : svg ? (
        // Mermaid's own sanitized SVG output (securityLevel "strict").
        <div className="diagram-block-svg" dangerouslySetInnerHTML={{ __html: svg }} />
      ) : (
        <div className="chart-block-note">Drawing diagram…</div>
      )}
    </figure>
  );
}
