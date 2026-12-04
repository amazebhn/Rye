import React, { useEffect, useId, useState } from "react";
import { Code2, Maximize2, Workflow } from "lucide-react";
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
          {svg && (
            <button type="button" className="chart-block-max" aria-label="Maximize diagram" title="Maximize" onClick={() => setFull(true)}>
              <Maximize2 size={13} aria-hidden="true" />
            </button>
          )}
        </span>
      </figcaption>
      {full && svg && (
        // The app's one full-screen viewer (tables and artifacts use it too): the drawing scaled to fill the window.
        <FullscreenFrame title="Diagram" label="Diagram viewer" closeLabel="Close full-screen diagram" onClose={() => setFull(false)}>
          <div className="diagram-full" dangerouslySetInnerHTML={{ __html: svg }} />
        </FullscreenFrame>
      )}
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
