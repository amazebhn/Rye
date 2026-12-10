import { describe, expect, test } from "bun:test";
import { FAN_CARD, STACK_AT, fanLayout, sentAsPending, stackLabel, stackUnits, type StackGroup } from "../../../apps/web/src/utils/attachments";

const f = (name: string, group: StackGroup) => ({ name, group });

describe("stacking items of one kind", () => {
  test("a kind with two or more is one stack where its first item was; a lone one stays separate", () => {
    const files = [f("a.png", "image"), f("x.pdf", "pdf"), f("b.png", "image"), f("n.txt", "file"), f("c.png", "image"), f("y.pdf", "pdf")];
    const units = stackUnits(files);
    expect(units.map((u) => (Array.isArray(u) ? u.map((x) => x.name) : u.name))).toEqual([
      ["a.png", "b.png", "c.png"],
      ["x.pdf", "y.pdf"],
      "n.txt",
    ]);
    expect(STACK_AT).toBe(2);
  });

  test("one of each kind stacks nothing, and order is kept", () => {
    const files = [f("a.png", "image"), f("n.txt", "file"), f("Refunds", "sop"), f("T-3", "task")];
    expect(stackUnits(files)).toEqual(files);
  });

  test("references stack by their kind, apart from files", () => {
    const items = [f("Refunds", "sop"), f("sql", "tool"), f("Escalation", "sop"), f("a.png", "image")];
    expect(stackUnits(items).map((u) => (Array.isArray(u) ? u.map((x) => x.name) : u.name))).toEqual([["Refunds", "Escalation"], "sql", "a.png"]);
  });

  test("labels", () => {
    expect(stackLabel("image", 4)).toBe("4 images");
    expect(stackLabel("pdf", 3)).toBe("3 PDFs");
    expect(stackLabel("file", 1)).toBe("1 file");
    expect(stackLabel("sop", 2)).toBe("2 SOPs");
    expect(stackLabel("quote", 3)).toBe("3 quotes");
  });

  test("sent files become ready composer items keyed by id, so an edit can remove them", () => {
    const [item] = sentAsPending([{ id: "att_1", name: "a.png", kind: "image", mime: "image/png", size: 10 }]);
    expect(item).toMatchObject({ key: "att_1", status: "ready", ref: { id: "att_1" } });
  });
});

describe("the fan", () => {
  test("never wider than its room, cards in order and spread, outer cards lean at most 10°", () => {
    for (const n of [3, 5, 10]) {
      for (const room of [326, 558]) {
        const fan = fanLayout(n, room);
        expect(fan.width).toBeLessThanOrEqual(room + 0.001);
        const xs = fan.cards.map((c) => c.x);
        for (let i = 1; i < n; i++) expect(xs[i]).toBeGreaterThan(xs[i - 1]);
        expect(Math.max(...fan.cards.map((c) => Math.abs(c.r)))).toBeLessThanOrEqual(10.0001);
        // The last card ends inside the fan, with room for its lean.
        expect(xs[n - 1] + FAN_CARD).toBeLessThan(fan.width);
        // Symmetric: the middle card is upright.
        expect(fan.cards[0].r).toBeCloseTo(-fan.cards[n - 1].r);
      }
    }
  });

  test("a few cards keep their natural spacing rather than stretching to fill the room", () => {
    const fan = fanLayout(3, 558);
    expect(fan.cards[1].x - fan.cards[0].x).toBeCloseTo(FAN_CARD * 0.72);
  });
});
