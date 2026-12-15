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
import { BITE_LIMITS, UI_CATALOG, UI_LIMITS, UI_SPAN_DOC } from "@rye/shared";
import { BITE_RECOGNIZER_HELP } from "./bites.js";

export const GUIDE_TOOL_NAME = "guide_tool";

interface Guide {
  /** When to read it, for the tool's description: one short clause. */
  when: string;
  text: string;
  /**
   * Read only from the one chat it is for (the board's, through `board_read_tool(guide=true)`): left out of
   * guide_tool's description and name list, so every other chat's prompt is unchanged.
   */
  hidden?: boolean;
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

/**
 * The ```ui block: a bento of tiles drawn by the web app's own components. Generated from the shared catalog
 * (@rye/shared ui.ts), which the web app also validates against, so the two can't drift (tests/ui-blocks.test.ts).
 */
const UI_BLOCKS = `# Summaries as a \`ui\` block

A reply can include a fenced code block with the language \`ui\` holding one JSON object, \`{"tiles": [ … ]}\`. Rye draws it as a bento: one block of tiles in a grid three wide, in the app's own style. Use it for the at-a-glance part of an answer: an investigation's headline numbers, what changed, the key findings, a caveat, next steps. Write the explanation around it in ordinary text; don't use it for a one-number answer or for long prose.

Tile types (every tile also takes ${UI_SPAN_DOC}):
${(Object.entries(UI_CATALOG) as Array<[string, { use: string; fields: Record<string, string> }]>)
  .map(([type, doc]) => `- \`${type}\`: ${doc.use}. ${Object.entries(doc.fields).map(([f, d]) => `\`${f}\` ${d}`).join("; ")}.`)
  .join("\n")}

Rules:
- At most ${UI_LIMITS.tiles} tiles. Lead with up to three \`highlight\` tiles, then the rest; fill each row (spans adding up to 3) so the grid has no holes.
- Numbers you show must come from your tool results. Put the stored result id in \`source\` when a tile is drawn from one.
- \`status\` says whether a change is good or bad for the user, not whether it went up: a rising error rate is bad.
- Text fields take \`**bold**\` and \`code\` only. Keep every text short: a tile is read at a glance.
- Don't repeat the tiles' numbers in a table or a list afterwards; the text around the block explains, it doesn't restate.

Example:
\`\`\`ui
{"tiles": [
  {"type": "highlight", "label": "Return rate", "value": "8.4%", "delta": "+2.1 pts", "status": "bad", "bars": [6.1, 6.4, 6.2, 6.3, 6.9, 7.6, 8.4]},
  {"type": "route", "span": 2, "label": "Week 48 → week 49", "from": {"value": "6.3%", "label": "Nov 24–30"}, "to": {"value": "8.4%", "label": "Dec 1–7"}, "status": "bad"},
  {"type": "finding", "span": 2, "title": "Late shipments drive it", "text": "71% of returns follow a delivery over 6 days; carrier B handled 64% of those.", "source": "res_7f2a"},
  {"type": "callout", "lead": "Week 48 is incomplete.", "text": "Carrier B's feed is missing Nov 26–27."},
  {"type": "steps", "span": 3, "title": "How I got here", "items": [{"text": "Joined \`orders_v2\` to \`returns\` on \`cust_ref\`", "done": true}, {"text": "Next: break carrier B down by warehouse"}]}
]}
\`\`\`
`;

/**
 * Creating or changing a bite from a chat (tools/bites.ts, group `bites`). The authoring chat's persona
 * (bites/authoring.ts) has no guide_tool and carries the same recognizer text in its own instructions.
 */
const BITES = `# Creating and editing bites

A bite is a kind of identifier (an order number, a customer ref, an account id) that Rye underlines wherever it appears in a chat. Hovering one shows its card: what it is, and the answer of a read-only lookup query for that value. Saving one changes what every chat underlines, so save only when the user asked for it in this chat; if they only might want one, offer it.

A bite has: \`name\` (short, e.g. "Order number"); \`description\` (one line for its card); \`recognizer\`; \`columns\` (where such values live); up to ${BITE_LIMITS.lookups} \`lookups\`; \`enabled\`.

${BITE_RECOGNIZER_HELP}

Pass the user's example values (or ones you saw in query results) as \`samples\`: the result marks each ✓ or ✗ and names ordinary text the recognizer would also match. Fix a ✗ or an ordinary match by saving again with the bite's \`id\`. Samples are only checked, never stored.

## Columns and lookups

- \`connection\` is a name from "Databases in this environment"; \`database\` is optional (the connection's default).
- \`columns\`: \`{connection, database, table, column}\` for each column that holds these values. Use the tables you have already looked at; find_tables_tool (group sql) finds others.
- A lookup is one read-only SELECT in that connection's dialect with exactly one \`:value\` where the value goes, outside quotes: \`SELECT status, total, placed_at FROM orders WHERE order_no = :value\`. Rye binds the value as a parameter (never quote \`:value\`) and limits the rows itself.
- \`fields\` pick the answer's columns the card shows, at most ${BITE_LIMITS.fields}, each \`{column, label}\` with a short label ("Status", "Placed"). Without fields it shows the first columns.
- Lookups are tried in order; the first that finds a row answers. Write SQL only from columns you have seen or the user named. Saving never runs it: say the user can try it from the bite's editor in Settings → Bites.

## Editing

Read the bite first (read_bite_tool) and pass its \`id\` with only the fields that change. \`columns\` and \`lookups\` replace the whole list, so send every lookup you keep. To stop underlining one, \`enabled: false\`. Never create a second bite for the same thing: list_bites_tool shows what exists.

After saving, say in a sentence or two what it recognises and what its card shows. Don't paste the definition.
`;

/** Read in a board's chat only (`board_read_tool(guide=true)`, boards/agent.ts). */
export const BOARD = `# Working on a board

A board holds an investigation as notes, the results and charts they rest on, and links. The user moves cards around; you say what a card is and what it links to, and Rye places it. Never give positions or sizes.

## board_edit_tool
Up to 12 ops, all or nothing. Cards are "c7"; \`as\` ("r1") names a card added in the same call.
- add: kind, body (Markdown), title
  - note: a sticky note, just its body. \`question: true\` asks something; \`answers\` names the question it answers. A note stating something should cite \`sources\`: the results, charts or notes it rests on (without one it shows "No source yet"; \`claim: false\` for a plain remark).
  - text: a few bold words heading a group of cards.
  - result: result_id ("res_…" from this chat); the rows are copied. Never paste rows.
  - chart: chart (a \`\`\`chart spec as JSON) and \`draws\`: its result card.
  - link: link {type: chat | note | task | url | artifact, ref, label}.
- update: card, then what changes: title, body, chart, link, sources (added), \`answered: true\` on a question, \`ruled_out: true\` on a note shown wrong.
- remove: card.
- link: from, to, an optional label ("because"); kind source when from cites to. unlink: from, to.

You may change cards you or another agent made, and tick any question answered. The user's other cards only when their message points at them; otherwise add a note or ask.

## board_read_tool
No arguments: the outline (a line per card). cards: ["c3"] reads cards whole (a result's SQL and rows). contains: words to filter by. offset: the next page.

## Habits
- One idea per note, checkable against its sources.
- Pin the result rather than restating its numbers.
- When the user asks about the board, answer in the chat.
`;

export const GUIDES: Record<string, Guide> = {
  "html-report": { when: "before writing an HTML page, report or dashboard with write_artifact_tool", text: HTML_REPORT },
  "ui-blocks": { when: "before putting a summary, headline numbers or a before/after in a ```ui block in your reply", text: UI_BLOCKS },
  bites: { when: "before save_bite_tool", text: BITES },
  board: { when: "in a board's chat, before board_edit_tool", text: BOARD, hidden: true },
};

const LISTED_GUIDES = Object.entries(GUIDES).filter(([, g]) => !g.hidden);

export const guideTools: Tool[] = [
  {
    name: GUIDE_TOOL_NAME,
    description:
      "Read one of Rye's how-to guides, once, before doing what it covers. Guides: " +
      LISTED_GUIDES.map(([name, g]) => `${name} (${g.when})`).join("; ") +
      ".",
    parameters: Type.Object({
      name: Type.Union(LISTED_GUIDES.map(([name]) => Type.Literal(name)), { description: "The guide's name." }),
    }),
  },
];

export function readGuide(args: { name?: string }): string {
  const name = String(args.name ?? "").trim();
  const guide = GUIDES[name];
  if (!guide) return `No guide named "${name}". Guides: ${LISTED_GUIDES.map(([n]) => n).join(", ")}.`;
  return guide.text;
}
