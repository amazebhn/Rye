import { describe, expect, test } from "bun:test";
import { UI_CATALOG, UI_LIMITS, UI_TILE_TYPES } from "@rye/shared";
import { readGuide, GUIDES } from "../src/tools/guides.js";
import { CORE_GROUP, getToolGroups } from "../src/tools/groups.js";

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
});
