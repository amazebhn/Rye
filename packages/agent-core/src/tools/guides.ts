/**
 * Guides: how-to text the model reads when it is about to do the thing, instead of text that sits in the
 * system prompt or in a tool's description on every call.
 *
 * The user is watching the size of the prompt. The HTML report guide was a thousand tokens inside
 * write_artifact_tool's description, paid on every call that had the file tools loaded whether or not
 * a page was being written. A tool's description now keeps one line and the guide's name; the guide is
 * returned once, by `guide_tool`, and is ordinary conversation after that. Put new long how-to text
 * here rather than in a description or the base prompt.
 */

import { type Tool } from "@earendil-works/pi-ai";
import { Type } from "typebox";

export const GUIDE_TOOL_NAME = "guide_tool";

interface Guide {
  /** When to read it, for the tool's description: one short clause. */
  when: string;
  text: string;
}

/**
 * How to make an HTML file look good: the report kit (artifacts/html-kit.ts) and the few layout and chart
 * rules that matter. Change it together with the kit; tests/html-kit.test.ts checks that every class and
 * variable named here exists in the stylesheet.
 */
const HTML_REPORT = `# Writing an HTML page or report

An HTML file is one self-contained page: inline all CSS, JS and data. Images may be https or data: URLs; every other external URL, CDN and network request is blocked. Build on Rye's report kit instead of styling from nothing. Rye swaps these three tags for inline copies when it serves the file:

- \`<link rel="stylesheet" href="rye:report.css">\` in <head>: the base look, in the app's light and dark themes.
- \`<script src="rye:chart.js"></script>\`: Chart.js 4, already themed (font, grid, tooltips, series colours).
- \`<i data-icon="trending-up"></i>\`: that Lucide icon, at the text's size and colour.

## The stylesheet

It styles plain h1–h3, p, lists, tables and code as a document built from rules and space, not boxes. Leave font-family unset (the page font is "Allo") unless you need monospace. Classes:

- \`.lede\`: one-line summary under the h1.
- \`.kpis\`: one ruled strip of 3–5 \`.kpi\`, each holding \`.kpi-label\`, \`.kpi-value\` and an optional \`.kpi-delta\`.
- \`.chart\`: holds only one <canvas>; no frame.
- \`.grid\`: side-by-side columns, e.g. two charts each under its own h3.
- \`.badge\`; \`.callout\` (a ruled note: start it with \`<strong>a few words.</strong>\`); \`.card\` (a plain bordered box, only when something must be set apart).
- \`th.num\` / \`td.num\`: right-aligned numbers. \`.muted\`. \`<footer>\` for sources and caveats.
- Add \`good\`, \`warn\` or \`bad\` to a \`.kpi-delta\`, \`.badge\`, \`.callout\` or icon when the value means that.

Colours are variables: \`--bg --surface --border --fg --muted --accent --good --warn --bad\`, series \`--c1\` to \`--c8\`. Use them, never hard-coded colours, so the page also works in dark mode and on paper (print styles are built in).

## Charts

\`new Chart(canvas, {type, data, options})\`. Leave dataset colours unset unless a colour carries meaning (then use \`rye.palette.good\` / \`.warn\` / \`.bad\`). One idea per chart; bars for comparing categories, lines for change over time; at most 8 series; no pie beyond 5 slices; never two y-axes; name units in titles or axis labels.

## Shape

h1 and \`.lede\` stating the conclusion, the \`.kpis\` strip, then sections that each open with what the chart or table shows. Keep tables to about 30 rows and export the rest as csv. Use an icon only where it helps reading (a \`.kpi-label\`, the start of a \`.callout\`), never as decoration or bullets, and no emoji. Add no styling of your own for looks: no rounded cards, coloured side stripes, gradients, shadows or entrance animations.

## Skeleton

\`\`\`html
<!doctype html>
<html lang="en">
<head>
<meta charset="utf-8">
<meta name="viewport" content="width=device-width, initial-scale=1">
<title>Checkout errors, week 48</title>
<link rel="stylesheet" href="rye:report.css">
<script src="rye:chart.js"></script>
</head>
<body>
<h1>Checkout errors fell 31% after Tuesday's fix</h1>
<p class="lede">Card declines are now the largest remaining cause.</p>
<div class="kpis">
  <div class="kpi"><div class="kpi-label">Failed checkouts</div><div class="kpi-value">1,204</div><div class="kpi-delta good">−31% vs last week</div></div>
</div>
<h2>Errors per day, by cause</h2>
<p>Gateway timeouts drop to near zero from Wednesday.</p>
<div class="chart"><canvas id="daily"></canvas></div>
<div class="callout warn"><i data-icon="triangle-alert"></i> <strong>Next step.</strong> …</div>
<footer>Source: payments.checkout_attempts, 24–30 Nov.</footer>
<script>
new Chart(document.getElementById("daily"), { type: "line", data: { labels: ["Mon", "Tue"], datasets: [{ label: "Timeouts", data: [210, 244] }] } });
</script>
</body>
</html>
\`\`\`
`;

export const GUIDES: Record<string, Guide> = {
  "html-report": { when: "before writing an HTML page, report or dashboard with write_artifact_tool", text: HTML_REPORT },
};

export const guideTools: Tool[] = [
  {
    name: GUIDE_TOOL_NAME,
    description:
      "Read one of Rye's how-to guides, once, before doing what it covers. Guides: " +
      Object.entries(GUIDES).map(([name, g]) => `${name} (${g.when})`).join("; ") +
      ".",
    parameters: Type.Object({
      name: Type.Union(Object.keys(GUIDES).map((name) => Type.Literal(name)), { description: "The guide's name." }),
    }),
  },
];

export function readGuide(args: { name?: string }): string {
  const name = String(args.name ?? "").trim();
  const guide = GUIDES[name];
  if (!guide) return `No guide named "${name}". Guides: ${Object.keys(GUIDES).join(", ")}.`;
  return guide.text;
}
