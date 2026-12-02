/**
 * The report kit for HTML files the agent writes (write_artifact_tool, format html).
 *
 * An HTML file runs in a sandbox that blocks every network request, so it can't load a stylesheet, an icon
 * font or a charting library from a CDN, and a model styling a page from nothing gives uneven results. The kit
 * is three things a page asks for by tag, which Rye swaps for inline copies when it serves the file (preview
 * and download alike, so a downloaded report is still one self-contained file):
 *
 *   <link rel="stylesheet" href="rye:report.css">   a base look in the app's own light and dark colours
 *   <script src="rye:chart.js"></script>            Chart.js 4, with defaults that match that look
 *   <i data-icon="trending-up"></i>                 a Lucide icon, drawn inline at the text's size and colour
 *
 * A <script> pointing at Chart.js on a CDN is swapped too: models write that out of habit, and it would
 * otherwise be blocked and leave the charts blank. The stored file keeps the tags, so it stays small.
 * The tool's description (tools/artifacts.ts) tells the model what the kit offers; change both together.
 *
 * The look is a document, not a dashboard of boxes: rules and space carry the structure, the way the app's
 * own lists do. The user called the first version's rounded cards, and its callout with a coloured stripe
 * down a rounded edge, an "AI smell". So: figures sit in one ruled strip, charts have no frame, a callout is
 * a ruled note whose first words carry the colour, and nothing has a large corner radius. Keep it that way.
 */

import { existsSync, readFileSync } from "node:fs";
import { dirname, join } from "node:path";

type Theme = "light" | "dark";

/** The app's tokens (apps/web/src/styles/tokens.css): surfaces, text tiers, status colours and the chart series. */
const PALETTE: Record<Theme, Record<string, string>> = {
  light: {
    bg: "#ffffff", surface: "#f7f6f3", border: "#ecebe7", fg: "#37352f", muted: "#6b6a64", faint: "#b4b3ad",
    accent: "#2a78d6", good: "#0f7b6c", warn: "#b4600d", bad: "#e03e3e",
    c1: "#2a78d6", c2: "#eb6834", c3: "#1baf7a", c4: "#eda100", c5: "#e87ba4", c6: "#008300", c7: "#6250d6", c8: "#e34948",
  },
  dark: {
    bg: "#1d1c1a", surface: "#272623", border: "#3a3834", fg: "#e8e6e0", muted: "#aaa79f", faint: "#85827a",
    accent: "#3987e5", good: "#54b9a5", warn: "#f0a95a", bad: "#f1736c",
    c1: "#3987e5", c2: "#d95926", c3: "#199e70", c4: "#c98500", c5: "#d55181", c6: "#0ca30c", c7: "#9085e9", c8: "#e66767",
  },
};

const vars = (theme: Theme) => Object.entries(PALETTE[theme]).map(([k, v]) => `--${k}:${v}`).join(";");
const STATUSES = ["good", "warn", "bad"] as const;

/**
 * The base stylesheet. Plain elements are styled so a page of headings, paragraphs and tables already reads
 * well; a few classes cover what reports are made of. The theme is the viewer's (`data-theme` on <html>, set by
 * Rye for the in-app preview; the system's otherwise).
 */
export const REPORT_CSS = [
  `:root{color-scheme:light;${vars("light")}}`,
  `@media (prefers-color-scheme:dark){:root:not([data-theme="light"]){color-scheme:dark;${vars("dark")}}}`,
  `:root[data-theme="dark"]{color-scheme:dark;${vars("dark")}}`,
  `*,*::before,*::after{box-sizing:border-box}`,
  `html{-webkit-text-size-adjust:100%}`,
  `body{margin:0 auto;max-width:1040px;padding:40px 28px 64px;background:var(--bg);color:var(--fg);font-size:15px;line-height:1.55;-webkit-font-smoothing:antialiased}`,
  `h1{font-size:26px;line-height:1.2;font-weight:650;letter-spacing:-.01em;margin:0 0 6px}`,
  `h2{font-size:17px;line-height:1.3;font-weight:600;margin:40px 0 10px}`,
  `h3{font-size:14px;line-height:1.35;font-weight:600;margin:20px 0 8px}`,
  `p{margin:0 0 12px}`,
  `ul,ol{margin:0 0 12px;padding-left:22px}li{margin:3px 0}`,
  `a{color:var(--accent);text-underline-offset:2px}`,
  `hr{border:0;border-top:1px solid var(--border);margin:28px 0}`,
  `small,.muted,figcaption{color:var(--muted)}small,figcaption{font-size:12.5px}`,
  `figure{margin:0 0 24px}figcaption{margin-top:6px}`,
  `footer{margin-top:40px;padding-top:14px;border-top:1px solid var(--border);font-size:12.5px;color:var(--muted)}`,
  `.lede{font-size:16px;color:var(--muted);margin:0 0 28px;max-width:72ch}`,
  `code,pre,kbd{font-family:ui-monospace,SFMono-Regular,Menlo,Consolas,monospace;font-size:.9em}`,
  `code{background:var(--surface);padding:1px 5px;border-radius:4px}`,
  `pre{background:var(--surface);border-radius:6px;padding:14px 16px;margin:0 0 16px;overflow:auto}pre code{background:none;padding:0}`,
  // Tables are the app's lists: a muted heading row, rows split by rules, no box.
  `table{width:100%;border-collapse:collapse;font-size:13.5px;font-variant-numeric:tabular-nums;margin:0 0 24px}`,
  `th{text-align:left;font-weight:500;font-size:12px;color:var(--muted);padding:8px 12px;border-bottom:1px solid var(--border);white-space:nowrap}`,
  `td{padding:9px 12px;border-bottom:1px solid var(--border);vertical-align:top}`,
  `th.num,td.num{text-align:right}`,
  `.grid{display:grid;grid-template-columns:repeat(auto-fit,minmax(220px,1fr));gap:8px 32px;margin:0 0 8px}`,
  `.grid>*{min-width:0}`,
  // The figures: one strip between two rules, split by hairlines (a rule under each row when it wraps). The
  // negative margins tuck the first column's and the last row's own hairlines under the strip's edge.
  `.kpis,.grid:has(>.kpi){display:grid;grid-template-columns:repeat(auto-fit,minmax(160px,1fr));gap:0;border-top:1px solid var(--border);border-bottom:1px solid var(--border);overflow:hidden;margin:0 0 32px}`,
  `.kpi{min-width:0;padding:14px 16px 15px 12px;margin:0 0 -1px -1px;border-left:1px solid var(--border);border-bottom:1px solid var(--border)}`,
  // A model writes a KPI's parts as <div> or as <p>: either way they carry only the spacing set here.
  `.kpi>*{margin:0}`,
  `.kpi-label{font-size:12.5px;color:var(--muted);margin-bottom:6px}`,
  `.kpi-value{font-size:26px;line-height:1.15;font-weight:600;letter-spacing:-.01em;font-variant-numeric:tabular-nums}`,
  `.kpi-delta{font-size:12.5px;color:var(--muted);margin-top:6px}`,
  ...STATUSES.map((s) => `.kpi-delta.${s}{color:var(--${s})}`),
  // A chart sits on the page like a figure in a document: no frame.
  `.chart{position:relative;height:300px;margin:0 0 24px;min-width:0}`,
  `.badge{display:inline-block;font-size:12px;font-weight:500;line-height:18px;padding:0 6px;border-radius:4px;background:var(--surface);color:var(--muted);white-space:nowrap}`,
  ...STATUSES.map((s) => `.badge.${s}{color:var(--${s});background:color-mix(in srgb,var(--${s}) 12%,transparent)}`),
  // A note set apart by rules. Its first words (or icon) carry the meaning's colour; no fill, no stripe.
  `.callout{border-top:1px solid var(--border);border-bottom:1px solid var(--border);padding:12px 12px;margin:0 0 24px}`,
  `.callout>:last-child{margin-bottom:0}`,
  ...STATUSES.map((s) => `.callout.${s} :is(strong,b,svg):first-child{color:var(--${s})}`),
  // For the rare thing that must be boxed off. Scrolls sideways rather than widening the page.
  `.card{border:1px solid var(--border);border-radius:6px;padding:16px 18px;margin:0 0 24px;min-width:0;overflow-x:auto}`,
  `.card>:first-child{margin-top:0}.card>:last-child{margin-bottom:0}`,
  `svg.icon{flex:none}`,
  ...STATUSES.map((s) => `svg.icon.${s}{color:var(--${s})}`),
  // A phone: one column, figures two to a row, and a wide table scrolls inside itself.
  `@media (max-width:600px){body{padding:24px 16px 40px}h1{font-size:22px}.kpi-value{font-size:22px}.grid{grid-template-columns:minmax(0,1fr)}.kpis,.grid:has(>.kpi){grid-template-columns:repeat(2,minmax(0,1fr))}table{display:block;overflow-x:auto}}`,
  // Paper: always the light colours, whatever theme the screen has (a dark page would print pale text on
  // white; the selectors repeat the dark rules' so this wins by coming later). Headings stay with what
  // follows them, nothing that reads as one piece is cut across pages, a table's heading row repeats, and a
  // link shows where it goes since paper can't be clicked. The charts are redrawn for paper by the script.
  `@media print{` +
    `:root,:root[data-theme="dark"],:root:not([data-theme="light"]){color-scheme:light;${vars("light")}}` +
    `@page{margin:16mm 14mm}` +
    `body{max-width:none;padding:0;font-size:12.5px;background:#fff;-webkit-print-color-adjust:exact;print-color-adjust:exact}` +
    `h1,h2,h3{break-after:avoid}p,li{orphans:3;widows:3}` +
    `.kpis,.kpi,.chart,.callout,.card,figure,tr,pre{break-inside:avoid}` +
    `thead{display:table-header-group}` +
    `.chart{height:260px}` +
    `a[href^="http"]::after{content:" (" attr(href) ")";font-size:.85em;color:var(--muted);word-break:break-all}` +
  `}`,
].join("\n");

/**
 * Runs right after Chart.js: makes its defaults match the stylesheet, so a chart with no styling of its own looks
 * like part of the page. Series take the app's chart colours in their fixed order (validated as a set for
 * colour-blind separation; a ninth series is grey rather than a repeat). Colours a page sets itself are kept.
 * Lines are straight between points: smoothing draws values that aren't in the data.
 */
const CHART_DEFAULTS = `(function(){
var C=window.Chart;if(!C||C.__rye)return;C.__rye=true;
var P=${JSON.stringify(PALETTE)};
var el=document.documentElement,t=el.getAttribute("data-theme");
if(t!=="light"&&t!=="dark")t=window.matchMedia&&matchMedia("(prefers-color-scheme: dark)").matches?"dark":"light";
var screen=t,p,series,d=C.defaults;
var color=function(i){return i<series.length?series[i]:p.faint};
// Everything that depends on the theme, so paper can have the light one and the screen its own back.
function theme(name){
p=P[name];series=[p.c1,p.c2,p.c3,p.c4,p.c5,p.c6,p.c7,p.c8];
window.rye={theme:name,colors:series.slice(),palette:p};
d.color=p.muted;d.borderColor=p.border;
d.set("plugins.legend",{position:"bottom",align:"start",labels:{usePointStyle:true,pointStyle:"circle",boxWidth:7,boxHeight:7,padding:16,color:p.muted}});
d.set("plugins.tooltip",{backgroundColor:name==="dark"?"#32302c":"#37352f",titleColor:"#ffffff",bodyColor:"#ffffff",padding:10,cornerRadius:6,boxPadding:5,usePointStyle:true,titleFont:{weight:"600"}});
d.set("plugins.title",{color:p.fg,align:"start",font:{size:14,weight:"600"},padding:{bottom:12}});
d.set("elements.arc",{borderWidth:2,borderColor:p.bg});
d.set("scale",{grid:{color:p.border,drawTicks:false},border:{display:false},ticks:{padding:8,color:p.muted}});
}
theme(screen);
d.font.family='"Allo",system-ui,-apple-system,"Segoe UI",sans-serif';d.font.size=12;
d.responsive=true;d.maintainAspectRatio=false;
if(window.matchMedia&&matchMedia("(prefers-reduced-motion: reduce)").matches)d.animation=false;else d.animation.duration=300;
d.set("plugins.colors",{enabled:false});
d.set("elements.line",{borderWidth:2,tension:0});
d.set("elements.point",{radius:0,hoverRadius:4,hitRadius:14});
d.set("elements.bar",{borderRadius:2});
d.set("datasets.bar",{maxBarThickness:44});
d.set("scales.category",{grid:{display:false}});
d.set("scales.time",{grid:{display:false}});
["line","bar"].forEach(function(k){C.overrides[k]=C.overrides[k]||{};C.overrides[k].interaction={mode:"index",intersect:false}});
var slices={pie:1,doughnut:1,polarArea:1};
// Colours the kit gave a dataset are marked as the kit's (__rye), so a change of theme can give them again;
// colours the page set are never touched.
function paint(chart){
chart.data.datasets.forEach(function(ds,i){
if(!ds.__rye&&(ds.backgroundColor!==undefined||ds.borderColor!==undefined))return;
ds.__rye=true;
var type=ds.type||chart.config.type;
if(slices[type]){ds.backgroundColor=(ds.data||[]).map(function(_,j){return color(j)});return}
var c=color(i);ds.borderColor=c;
ds.backgroundColor=type==="line"||type==="radar"?c+"26":c;
if(type==="line"||type==="radar"){ds.pointBackgroundColor=c}
});}
C.register({id:"ryeColors",beforeLayout:paint});
// Printing: the charts are drawn again in the light colours and at the paper's width, without animation
// (a canvas keeps whatever was last drawn on it), then put back as they were.
// A chart copies its axes' defaults when it is made, so those colours are swapped on the chart itself, and only
// where they are still the kit's (a colour the page chose is left alone).
function redraw(name){
var was=p;theme(name);
var swap=function(o,from,to){if(o&&o.color===from)o.color=to};
Object.keys(C.instances).forEach(function(k){
var chart=C.instances[k],scales=chart.options.scales||{};
Object.keys(scales).forEach(function(id){var s=scales[id];swap(s.grid,was.border,p.border);swap(s.ticks,was.muted,p.muted);swap(s.title,was.muted,p.muted)});
chart.resize();chart.update("none");
});
}
window.addEventListener("beforeprint",function(){redraw("light")});
window.addEventListener("afterprint",function(){redraw(screen)});
})();`;

let chartJsText: string | null = null;

/** Chart.js's browser build, read once. The package doesn't export the file, so it is found beside its entry point. */
function chartJs(): string {
  if (chartJsText === null) {
    const dist = dirname(Bun.fileURLToPath(import.meta.resolve("chart.js")));
    chartJsText = readFileSync(join(dist, "chart.umd.min.js"), "utf8").replace(/\n?\/\/# sourceMappingURL=.*$/m, "");
  }
  return chartJsText;
}

let iconDir: string | null = null;
const iconCache = new Map<string, string | null>();

/**
 * The drawing inside one Lucide icon (its paths), or null when there is no icon of that name. Read from the
 * `lucide-static` package's files; `name` is already limited to letters, digits and dashes by the caller.
 */
function lucideIcon(name: string): string | null {
  const known = iconCache.get(name);
  if (known !== undefined) return known;
  iconDir ??= join(dirname(Bun.fileURLToPath(import.meta.resolve("lucide-static/package.json"))), "icons");
  const file = join(iconDir, `${name}.svg`);
  const inner = existsSync(file) ? /<svg\b[^>]*>([\s\S]*?)<\/svg>/.exec(readFileSync(file, "utf8"))?.[1] : undefined;
  const drawing = inner ? inner.replace(/\s*\n\s*/g, "").trim() : null;
  iconCache.set(name, drawing);
  return drawing;
}

const CSS_LINK = /<link\b[^>]*\bhref\s*=\s*["']rye:report\.css["'][^>]*>/gi;
// The kit's own tag, or Chart.js from anywhere else ("…/npm/chart.js", "…/chart.umd.min.js", "…/Chart.min.js").
const CHART_SCRIPT = /<script\b[^>]*\bsrc\s*=\s*["'](?:rye:chart\.js|[^"']*chart(?:\.umd)?(?:\.min)?\.js(?:[@/?#][^"']*)?)["'][^>]*>\s*<\/script\s*>/gi;
// <i data-icon="name"></i>; Lucide's own data-lucide spelling too, which models know.
const ICON_TAG = /<i\b([^>]*?)\bdata-(?:icon|lucide)\s*=\s*["']([a-z0-9-]+)["']([^>]*)>\s*<\/i\s*>/gi;

export interface HtmlKitOptions {
  /** For tests: the library's text, so they needn't read 200 KB from node_modules. */
  chartJs?: () => string;
  /** For tests: an icon's drawing by name, or null when there is none. */
  icon?: (name: string) => string | null;
}

/** Whether a page asks for any part of the kit. */
export function usesHtmlKit(html: string): boolean {
  CSS_LINK.lastIndex = 0;
  CHART_SCRIPT.lastIndex = 0;
  ICON_TAG.lastIndex = 0;
  return CSS_LINK.test(html) || CHART_SCRIPT.test(html) || ICON_TAG.test(html);
}

/**
 * The page with its kit tags replaced by inline copies. The stylesheet and the library each go in once, where
 * their first tag was; every icon tag becomes its drawing (an unknown name becomes nothing rather than a hole).
 */
export function expandHtmlKit(html: string, opts: HtmlKitOptions = {}): string {
  let css = false;
  let chart = false;
  const icon = opts.icon ?? lucideIcon;
  // Function replacements throughout: the library's text holds "$&"-like sequences a string replacement would expand.
  return html
    .replace(CSS_LINK, () => {
      if (css) return "";
      css = true;
      return `<style data-rye="report.css">\n${REPORT_CSS}\n</style>`;
    })
    .replace(CHART_SCRIPT, () => {
      if (chart) return "";
      chart = true;
      return `<script data-rye="chart.js">${(opts.chartJs ?? chartJs)()}</script><script data-rye="chart-defaults">${CHART_DEFAULTS}</script>`;
    })
    .replace(ICON_TAG, (_tag, before: string, name: string, after: string) => {
      const drawing = icon(name);
      if (!drawing) return "";
      // Any class on the tag is kept (good/warn/bad colour it). The size is on the element itself, so an icon
      // is the text's size even on a page that doesn't use the stylesheet.
      const extra = (/\bclass\s*=\s*["']([^"']*)["']/i.exec(`${before} ${after}`)?.[1] ?? "").replace(/[^\w -]/g, "").trim();
      return (
        `<svg class="icon${extra ? ` ${extra}` : ""}" data-icon="${name}" width="1em" height="1em" viewBox="0 0 24 24" fill="none" stroke="currentColor" ` +
        `stroke-width="2" stroke-linecap="round" stroke-linejoin="round" aria-hidden="true" style="vertical-align:-0.14em">${drawing}</svg>`
      );
    });
}

/** Sets the viewer's theme on <html> before anything else runs (the in-app preview passes the app's own theme). */
export function themeScript(theme: string | undefined): string {
  return theme === "light" || theme === "dark" ? `<script data-rye="theme">document.documentElement.setAttribute("data-theme","${theme}")</script>` : "";
}
