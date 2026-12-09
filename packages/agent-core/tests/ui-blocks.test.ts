import { describe, expect, test } from "bun:test";
import { UI_CATALOG, UI_LIMITS, UI_TILE_TYPES, UI_TIMELINE_MIN_SPAN, type UiTileType } from "@rye/shared";
import { readGuide, GUIDES } from "../src/tools/guides.js";
import { CORE_GROUP, getToolGroups } from "../src/tools/groups.js";
import { fillRows, parseUiSpec, tileText, wideOnTwoColumns } from "../../../apps/web/src/utils/uiSpec";

// The ```ui block's guide is generated from the shared catalog the web app validates against; these keep them in step.
describe("ui-blocks guide", () => {
  const guide = readGuide({ name: "ui-blocks" });

  test("names every tile type and every field the catalog has", () => {
    for (const type of UI_TILE_TYPES) {
      expect(guide).toContain(`\`${type}\``);
      for (const field of Object.keys(UI_CATALOG[type].fields)) expect(guide).toContain(`\`${field}\``);
    }
    expect(guide).toContain(`At most ${UI_LIMITS.tiles} tiles`);
  });

  test("its example is a valid block using only catalog types", () => {
    const fence = /```ui\n([\s\S]*?)\n```/.exec(guide);
    expect(fence).not.toBeNull();
    const spec = JSON.parse(fence![1]) as { tiles: Array<{ type: string }> };
    expect(spec.tiles.length).toBeGreaterThan(2);
    for (const t of spec.tiles) expect(UI_TILE_TYPES as readonly string[]).toContain(t.type);
  });

  test("is offered by guide_tool, which is always loaded", () => {
    expect(Object.keys(GUIDES)).toContain("ui-blocks");
    const core = getToolGroups().find((g) => g.id === CORE_GROUP);
    expect(core?.tools.map((t) => t.name)).toContain("guide_tool");
  });

  test("describes the timeline tile and its cap", () => {
    const line = guide.split("\n").find((l) => l.startsWith("- `timeline`"));
    expect(line).toBeDefined();
    for (const field of ["`events`", "when", "label", "detail?", "tone?"]) expect(line).toContain(field);
    expect(line).toContain(`up to ${UI_LIMITS.events}`);
  });
});

// The web app's parser (apps/web utils/uiSpec.ts) against the same catalog.
describe("ui block parser", () => {
  const parse = (tiles: unknown[]) => parseUiSpec(JSON.stringify({ tiles }));

  test("parses a tile of every catalog type, so the parser knows each one", () => {
    const one: Record<UiTileType, unknown> = {
      highlight: { type: "highlight", label: "Rate", value: "8%" },
      route: { type: "route", from: "1", to: "2" },
      steps: { type: "steps", items: ["a"] },
      timeline: { type: "timeline", events: [{ when: "Mar 3", label: "Shipped" }] },
      finding: { type: "finding", title: "T", text: "x" },
      callout: { type: "callout", text: "x" },
      table: { type: "table", columns: ["a"], rows: [["1"]] },
    };
    const parsed = parse(UI_TILE_TYPES.map((t) => one[t]));
    expect(parsed.ok).toBe(true);
    if (!parsed.ok) return;
    expect(parsed.spec.dropped).toEqual([]);
    expect(parsed.spec.tiles.map((t) => t.type)).toEqual([...UI_TILE_TYPES]);
  });

  test("accepts a good timeline, keeping order, details and only the tones given", () => {
    const parsed = parse([
      {
        type: "timeline",
        title: "What happened",
        events: [
          { when: "Mar 3", label: "Price change shipped", detail: "**+4%** on plan B" },
          { when: "Mar 5", label: "Returns start climbing", tone: "bad" },
          { when: "09:41", label: "Rollback", tone: "good" },
        ],
      },
    ]);
    expect(parsed.ok).toBe(true);
    if (!parsed.ok) return;
    const t = parsed.spec.tiles[0];
    expect(t.type).toBe("timeline");
    if (t.type !== "timeline") return;
    expect(t.title).toBe("What happened");
    expect(t.events).toEqual([
      { when: "Mar 3", label: "Price change shipped", detail: "**+4%** on plan B", tone: undefined },
      { when: "Mar 5", label: "Returns start climbing", detail: undefined, tone: "bad" },
      { when: "09:41", label: "Rollback", detail: undefined, tone: "good" },
    ]);
    // "Ask about this" quotes the events.
    expect(tileText(t)).toBe("What happened\nMar 3 · Price change shipped: **+4%** on plan B\nMar 5 · Returns start climbing\n09:41 · Rollback");
  });

  test("drops events without a when or a label, and unknown tones", () => {
    const parsed = parse([
      {
        type: "timeline",
        events: [
          "just text",
          { label: "No date" },
          { when: "Mar 1" },
          { when: "  ", label: "Blank date" },
          { when: "Mar 2", label: "Kept", tone: "purple" },
          null,
        ],
      },
    ]);
    expect(parsed.ok).toBe(true);
    if (!parsed.ok) return;
    const t = parsed.spec.tiles[0];
    if (t.type !== "timeline") throw new Error("expected a timeline");
    expect(t.events).toEqual([{ when: "Mar 2", label: "Kept", detail: undefined, tone: undefined }]);
  });

  test("a timeline with no usable events is dropped with a reason", () => {
    const parsed = parse([{ type: "callout", text: "x" }, { type: "timeline", events: [{ when: "Mar 1" }] }]);
    expect(parsed.ok).toBe(true);
    if (!parsed.ok) return;
    expect(parsed.spec.tiles.map((t) => t.type)).toEqual(["callout"]);
    expect(parsed.spec.dropped[0]).toContain("timeline 2");
  });

  test("enforces the event cap", () => {
    const events = Array.from({ length: UI_LIMITS.events + 4 }, (_, i) => ({ when: `Day ${i + 1}`, label: `Event ${i + 1}` }));
    const parsed = parse([{ type: "timeline", events }]);
    if (!parsed.ok) throw new Error(parsed.error);
    const t = parsed.spec.tiles[0];
    if (t.type !== "timeline") throw new Error("expected a timeline");
    expect(t.events).toHaveLength(UI_LIMITS.events);
    expect(t.events.at(-1)?.label).toBe(`Event ${UI_LIMITS.events}`);
  });

  test("a timeline covers at least two columns and a whole narrow row, and the grid stays full", () => {
    const parsed = parse([
      { type: "highlight", label: "Rate", value: "8%" },
      { type: "timeline", span: 1, events: [{ when: "Mar 3", label: "Shipped" }] },
      { type: "highlight", label: "Count", value: "12" },
    ]);
    if (!parsed.ok) throw new Error(parsed.error);
    const { tiles } = parsed.spec;
    expect(tiles[1].span).toBe(UI_TIMELINE_MIN_SPAN);
    const s3 = fillRows(tiles.map((t) => t.span), 3);
    const s2 = fillRows(tiles.map((t) => t.span), 2, tiles.map(wideOnTwoColumns));
    // Three columns: highlight + timeline fill a row, the last highlight stretches over the next. Two: one each.
    expect(s3).toEqual([1, 2, 3]);
    expect(s2).toEqual([2, 2, 2]);
  });
});
