/**
 * The ```ui block: a bento of tiles the agent writes in a reply as one JSON object, drawn by Rye's own components
 * (apps/web components/chat/UiBlock.tsx). This catalog is the one list of tile types and their fields: the agent's
 * guide (`guide_tool("ui-blocks")`, agent-core tools/guides.ts) is generated from it and the web app validates
 * against it, so the two can't drift (tests/ui-blocks.test.ts).
 */

export const UI_TILE_TYPES = ["highlight", "route", "steps", "timeline", "finding", "callout", "table"] as const;
export type UiTileType = (typeof UI_TILE_TYPES)[number];

export const UI_STATUSES = ["good", "bad", "warn", "neutral"] as const;
export type UiStatus = (typeof UI_STATUSES)[number];

/** Limits the web app enforces (and the guide states). */
export const UI_LIMITS = { tiles: 9, bars: 40, steps: 8, events: 8, tableRows: 10, tableColumns: 5, text: 400 } as const;

/** The fewest columns (of 3) a timeline covers: in one column its dates leave its events too little room. */
export const UI_TIMELINE_MIN_SPAN = 2;

export interface UiTileDoc {
  /** One line: what the tile is for. */
  use: string;
  /** Field → what it holds. Required fields first; "?" marks optional ones. */
  fields: Record<string, string>;
}

export const UI_CATALOG: Record<UiTileType, UiTileDoc> = {
  highlight: {
    use: "one headline number",
    fields: {
      label: "what the number is, a few words",
      value: 'the number as it should read ("8.4%", "$41.2k", "12,480")',
      "delta?": 'the change, sign included ("+2.1 pts", "−3%")',
      "status?": "good | bad | warn | neutral: colours the delta",
      "note?": 'a short qualifier ("vs 6.3% the week before")',
      "bars?": "up to 40 numbers, oldest first: a small bar series under the value; the last few take the status colour",
    },
  },
  route: {
    use: "a before → after comparison (two periods, two states)",
    fields: {
      "label?": 'what changed ("Week 48 → week 49")',
      from: '{"value": "6.3%", "label?": "Nov 24–30"}',
      to: '{"value": "8.4%", "label?": "Dec 1–7"}',
      "status?": "good | bad | warn | neutral: colours the end point",
    },
  },
  steps: {
    use: "milestones: how the answer was reached, or what happens next",
    fields: {
      "title?": 'a heading ("How I got here")',
      items: 'up to 8 of {"text": "…", "done?": true} — done items are filled, the rest hollow',
    },
  },
  timeline: {
    use: "dated events in order (what happened when); at least 2 columns wide",
    fields: {
      "title?": "a heading",
      events: 'up to 8 of {"when": "Mar 3" or "09:41", "label": "…", "detail?": "…", "tone?": "good | bad | warn | neutral"}, oldest first; tone colours the event\'s dot',
    },
  },
  finding: {
    use: "one conclusion in a sentence or two",
    fields: {
      title: "the finding, short",
      text: "the evidence, one or two sentences",
      "source?": "the stored result it came from (res_…): shown as a link that opens it",
    },
  },
  callout: {
    use: "a caveat, risk or open question",
    fields: {
      "tone?": "warn (default) | bad | good | neutral",
      "lead?": 'the first words, in the tone\'s colour ("Week 48 is incomplete.")',
      text: "the rest of the note",
    },
  },
  table: {
    use: "a small ranked list or breakdown",
    fields: {
      "title?": "a heading",
      columns: "up to 5 column names",
      rows: "up to 10 rows, each an array of cells in column order",
      "source?": "the stored result it came from (res_…)",
    },
  },
};

/** Every tile also takes `span` (1–3 columns; phones show at most 2, and a span of 2 or more takes the whole row). */
export const UI_SPAN_DOC = "span?: 1 | 2 | 3 — columns the tile covers (default 1; the grid is 3 wide)";
