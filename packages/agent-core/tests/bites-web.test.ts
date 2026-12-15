// The pure parts of Bites in the web app (apps/web/src/utils/biteView.ts): marking values in a reply's Markdown tree
// and in a user's message, and what the card shows.
import { describe, expect, test } from "bun:test";
import { BITE_LIMITS, compileBites, type BiteLookupResult, type BiteRecognizer, type BiteView } from "@rye/shared";
import {
  BITE_ATTR,
  BITE_VALUE_ATTR,
  DEFAULT_CARD_FIELDS,
  biteSummaryLine,
  kindLine,
  cardFields,
  cardState,
  formatCell,
  infoRows,
  isStatusValue,
  lookupTable,
  sqlTable,
  isWideField,
  layoutFields,
  remarkBites,
  reservedLayout,
  splitBites,
  stateMessage,
  waitingFields,
  LOOKUP_ERROR_MS,
  LOOKUP_FRESH_MS,
  LOOKUP_KEEP_MS,
  allFields,
  answerForLookup,
  checkedAgo,
  isLastingError,
  keepsAnswer,
  lookupCacheKey,
  lookupFreshness,
  lookupPlan,
  replacesEntry,
  waitingToDrop,
  type LookupAnswer,
} from "../../../apps/web/src/utils/biteView";

type Node = { type: string; value?: string; children?: Node[]; data?: { hProperties?: Record<string, string> } };

const ORDER: BiteRecognizer = { kind: "shape", prefixes: ["ORD-"], parts: [{ chars: "upper", min: 2, max: 2 }, { chars: "digit", min: 6, max: 6 }] };
const IP: BiteRecognizer = { kind: "builtin", type: "ip" };
const compiled = compileBites([
  { id: 1, name: "Order number", recognizer: ORDER },
  { id: 2, name: "IP address", recognizer: IP },
]);
const all = { compiled, allowed: () => true };
const text = (value: string): Node => ({ type: "text", value });
const para = (...children: Node[]): Node => ({ type: "paragraph", children });
const run = (root: Node, options = all) => {
  remarkBites(options)(root as never);
  return root;
};
/** The marks in a tree, as "id:value". */
const marks = (node: Node): string[] => [
  ...(node.type === "biteMark" ? [`${node.data!.hProperties![BITE_ATTR]}:${node.data!.hProperties![BITE_VALUE_ATTR]}`] : []),
  ...(node.children ?? []).flatMap(marks),
];

describe("remarkBites", () => {
  test("prose and sentence ends; the text round a mark is kept", () => {
    const root = run({ type: "root", children: [para(text("See ORD-AB123456. Then ORD-CD000001!"))] });
    expect(marks(root)).toEqual(["1:ORD-AB123456", "1:ORD-CD000001"]);
    const p = root.children![0].children!;
    expect(p.map((n) => (n.type === "text" ? n.value : `[${n.children![0].value}]`)).join("")).toBe("See [ORD-AB123456]. Then [ORD-CD000001]!");
  });

  test("table cells, and IP addresses only there and in code, never in prose", () => {
    const root = run({
      type: "root",
      children: [
        para(text("from 10.2.3.4 today")),
        { type: "table", children: [{ type: "tableRow", children: [{ type: "tableCell", children: [text("10.2.3.4")] }, { type: "tableCell", children: [text("ORD-AB123456")] }] }] },
        para({ type: "inlineCode", value: "10.9.9.9" }),
      ],
    });
    expect(marks(root)).toEqual(["2:10.2.3.4", "1:ORD-AB123456", "2:10.9.9.9"]);
  });

  test("a code span that is one whole value is marked whole; part of one, a fenced block, a link are not", () => {
    const root = run({
      type: "root",
      children: [
        para({ type: "inlineCode", value: "ORD-AB123456" }, { type: "inlineCode", value: "id = ORD-AB123456" }),
        { type: "code", value: "ORD-AB123456" },
        para({ type: "link", children: [text("ORD-AB123456")] }),
      ],
    });
    expect(marks(root)).toEqual(["1:ORD-AB123456"]);
    const wrapped = root.children![0].children![0];
    expect(wrapped.type).toBe("biteMark");
    expect(wrapped.children![0]).toEqual({ type: "inlineCode", value: "ORD-AB123456" });
  });

  test("only allowed bites; nothing at all without options", () => {
    expect(marks(run({ type: "root", children: [para(text("ORD-AB123456"))] }, { compiled, allowed: (id) => id !== 1 }))).toEqual([]);
    const root = { type: "root", children: [para(text("ORD-AB123456"))] };
    remarkBites(undefined)(root as never);
    expect(marks(root)).toEqual([]);
  });

  test("at most 40 marks a reply, across nodes", () => {
    const many = (from: number) => Array.from({ length: 30 }, (_, i) => `ORD-AB${String(from + i).padStart(6, "0")}`).join(" ");
    const root = run({ type: "root", children: [para(text(many(0))), para(text(many(100)))] });
    expect(marks(root)).toHaveLength(BITE_LIMITS.marksPerReply);
  });

  test("nothing past the first 50,000 characters", () => {
    const root = run({ type: "root", children: [para(text("x".repeat(50_000))), para(text("ORD-AB123456"))] });
    expect(marks(root)).toEqual([]);
  });
});

describe("splitBites (the user's own messages)", () => {
  test("pieces of text and values; IP counts there", () => {
    expect(splitBites("check ORD-AB123456 from 10.2.3.4", compiled, () => true)).toEqual(["check ", { bite: 1, value: "ORD-AB123456" }, " from ", { bite: 2, value: "10.2.3.4" }]);
    expect(splitBites("nothing here", compiled, () => true)).toEqual(["nothing here"]);
  });
});

describe("the card", () => {
  const bite = (over: Partial<BiteView> = {}) =>
    ({
      recognizer: ORDER,
      name: "Order number",
      lookups: [{ connection: "shop", database: "", sql: "", fields: [{ column: "status", label: "Status" }, { column: "total", label: "Total" }], timeoutMs: 5000, available: true }],
      ...over,
    }) as BiteView;
  const result = (rows: BiteLookupResult["rows"], columns = ["order_no", "status", "total"]): BiteLookupResult => ({ lookup: 0, connection: "shop", database: "shop_v2", columns, rows, more: false, ms: 12 });

  test("which state it shows", () => {
    expect(cardState(bite(), null)).toEqual({ kind: "idle" });
    expect(cardState(bite(), { loading: true })).toEqual({ kind: "loading" });
    expect(cardState(bite(), { loading: false, result: result([{ status: "shipped" }]) }).kind).toBe("found");
    expect(cardState(bite(), { loading: false, result: result([]) }).kind).toBe("empty");
    expect(cardState(bite(), { loading: false, error: { error: "x", code: "timeout" } }).kind).toBe("error");
    expect(cardState(bite({ lookups: [] }), null)).toEqual({ kind: "none" });
    expect(cardState(bite({ recognizer: IP, lookups: [] }), null)).toEqual({ kind: "ip" });
  });

  test("rows reserved from the definition; fields from the lookup, else the first columns", () => {
    // Two narrow fields share one row (two on a phone).
    expect(reservedLayout(bite())).toEqual({ rows: 1, fields: 2 });
    expect(reservedLayout(bite({ lookups: [{ ...bite().lookups[0], fields: [] }] }))).toEqual({ rows: 2, fields: DEFAULT_CARD_FIELDS });
    expect(reservedLayout(bite({ lookups: [] }))).toEqual({ rows: 0, fields: 0 });
    expect(cardFields(bite(), result([{}]))).toEqual([{ column: "status", label: "Status", wide: false }, { column: "total", label: "Total", wide: false }]);
    // Columns the lookup doesn't name: no more than it reserved, paired.
    expect(cardFields(bite(), result([{}], ["a", "b", "c", "d"]))).toEqual([{ column: "a", label: "a", wide: false }, { column: "b", label: "b", wide: false }]);
    const noFields = bite({ lookups: [{ ...bite().lookups[0], fields: [] }] });
    expect(cardFields(noFields, result([{}], ["customer_name", "b", "c", "d", "e"])).map((f) => [f.column, f.wide])).toEqual([["customer_name", false], ["b", false], ["c", false], ["d", false]]);
    // The most any lookup can fill.
    const two = bite({ lookups: [bite().lookups[0], { ...bite().lookups[0], fields: [{ column: "a", label: "A" }, { column: "email", label: "Email" }, { column: "b", label: "B" }] }] });
    expect(reservedLayout(two)).toEqual({ rows: 3, fields: 3 });
  });

  test("ten fields take about five rows: long text spans the row, no field is left alone before it", () => {
    const f = (column: string, label = column) => ({ column, label });
    const ten = [f("id", "Order"), f("status"), f("customer_name", "Customer"), f("qty"), f("total"), f("placed_at", "Placed"), f("region"), f("Email"), f("item"), f("is_active", "Active")];
    const laid = layoutFields(ten);
    expect(laid.fields.filter((x) => x.wide).map((x) => x.column)).toEqual(["customer_name", "Email"]);
    // id+status, customer, qty+total, placed+region, email, item+active.
    expect(laid.rows).toBe(6);
    // A narrow field alone before a wide one is stretched over its row.
    const stretched = layoutFields([f("qty"), f("email"), f("total")]);
    expect(stretched.fields.map((x) => x.wide)).toEqual([true, true, false]);
    expect(stretched.rows).toBe(3);
    expect(layoutFields(ten.filter((x) => x.column !== "customer_name" && x.column !== "Email")).rows).toBe(4);
    expect(layoutFields(ten, false).rows).toBe(5);
    for (const [column, label] of [["shippingAddress", "Ship to"], ["first_name", "First"], ["notes", "Notes"], ["x", "Full name"], ["support_url", "Link"]]) expect(isWideField({ column, label })).toBe(true);
    for (const [column, label] of [["named_total", "Total"], ["qty", "Qty"], ["placed_at", "Placed"], ["username_id", "User"]]) expect(isWideField({ column, label })).toBe(false);
    // Waiting shows the plan's labels in its layout.
    expect(waitingFields(bite()).map((x) => x.label)).toEqual(["Status", "Total"]);
  });

  test("the ⓘ: the type, where the answer came from (the table from the SQL), how long it took, the description", () => {
    expect(sqlTable("SELECT status FROM orders WHERE order_no = :value")).toBe("orders");
    expect(sqlTable('select * from "sales"."orders" o join x on 1=1')).toBe("sales.orders");
    // The outer query's table, not a subquery's; a FROM in a string or comment doesn't count.
    expect(sqlTable("SELECT c.name, (SELECT count(*) FROM orders_v2 o) AS n FROM customers c")).toBe("customers");
    expect(sqlTable("SELECT 'from x (' AS a, b FROM real_one WHERE id IN (SELECT id FROM other)")).toBe("real_one");
    expect(sqlTable("-- from nowhere\nSELECT 1 FROM `shop`.`items`")).toBe("shop.items");
    expect(sqlTable("SELECT :value AS v")).toBeNull();
    expect(sqlTable("SELECT * FROM (SELECT 1) t")).toBeNull();
    const b = bite({
      columns: [{ connection: "shop", database: "shop_v2", table: "orders_tbl", column: "order_no" }],
      lookups: [{ ...bite().lookups[0], sql: "SELECT status, total FROM orders WHERE order_no = :value" }],
    });
    expect(lookupTable(b, 0)).toBe("orders");
    expect(lookupTable(bite({ ...b, lookups: [{ ...b.lookups[0], sql: "SELECT :value AS v" }] }), 0)).toBe("orders_tbl");
    expect(lookupTable(b, 3)).toBeNull();

    const found = infoRows(b, { kind: "found", result: result([{ status: "x" }]) });
    expect(found.map((r) => r.label)).toEqual(["Type", "From", "Took"]);
    expect(found[0].value).toBe("Order number · ORD- + 2 capital letters + 6 digits");
    expect(found[1].value).toBe("shop · shop_v2 · orders");
    expect(found[2].value).toBe("12 ms");
    const many = infoRows(b, { kind: "found", result: { ...result([{}, {}, {}, {}, {}]), more: true } });
    expect(many.find((r) => r.label === "Matches")?.value).toBe("More than 5; the first 5 shown");
    expect(infoRows(b, { kind: "loading" })[1].value).toMatch(/^shop.*orders \(looking up…\)$/);
    const ip = infoRows(bite({ recognizer: IP, lookups: [], name: "IP address", description: "Seen in logs." }), { kind: "ip" });
    expect(ip.map((r) => r.label)).toEqual(["Type", "Lookup", "About"]);
    expect(ip[0].value).toBe("IP address · Any IPv4 or IPv6 address");
    expect(ip[2].value).toBe("Seen in logs.");
  });

  test("a list's line under the name: the description when it says more than the name, else what it recognises", () => {
    const ipBite = { name: "IP address", recognizer: IP, description: "" };
    expect(kindLine(ipBite)).toBe("Any IPv4 or IPv6 address");
    expect(biteSummaryLine(ipBite)).toBe("Any IPv4 or IPv6 address");
    expect(biteSummaryLine({ ...ipBite, description: "IP Address." })).toBe("Any IPv4 or IPv6 address");
    expect(biteSummaryLine({ ...ipBite, description: "Seen in the access logs." })).toBe("Seen in the access logs.");
    expect(biteSummaryLine({ name: "Order number", recognizer: ORDER, description: "" })).toBe("ORD- + 2 capital letters + 6 digits");
  });

  test("status-like values are tags; other text is not", () => {
    const status = { column: "status", label: "Status" };
    const other = { column: "note", label: "Note" };
    expect(isStatusValue(other, true)).toBe(true);
    expect(isStatusValue(other, "cancelled")).toBe(true);
    expect(isStatusValue(other, "Active")).toBe(true);
    expect(isStatusValue(status, "on hold")).toBe(true);
    expect(isStatusValue(other, "on hold")).toBe(false);
    expect(isStatusValue(status, "ORD-AB123456")).toBe(false);
    expect(isStatusValue(status, "waiting for the customer to reply")).toBe(false);
    expect(isStatusValue(status, 3)).toBe(false);
    expect(isStatusValue(status, null)).toBe(false);
  });

  test("formatting a field: dates in the user's clock, numbers, empties, one line", () => {
    expect(formatCell(null)).toBe("—");
    expect(formatCell("")).toBe("—");
    expect(formatCell(true)).toBe("Yes");
    expect(formatCell(1284.5, {}, "en-US")).toBe("1,284.5");
    expect(formatCell(1_700_000_000_000, {}, "en-US")).toBe("1700000000000");
    expect(formatCell("2026-12-09T14:02:00Z", { timeZone: "UTC", hour12: false }, "en-GB")).toMatch(/^9 Dec 2026,? (at )?14:02$/);
    expect(formatCell("2026-12-09", {}, "en-GB")).toBe("9 Dec 2026");
    expect(formatCell("two\nlines")).toBe("two lines");
  });

  test("the ⓘ says when the answer was checked, and that it is being checked again", () => {
    const b = bite({ columns: [] });
    const at = 1_000_000;
    expect(infoRows(b, { kind: "found", result: result([{ status: "x" }]) }, { at, now: at + 10_000 }).find((r) => r.label === "Checked")?.value).toBe("just now");
    expect(infoRows(b, { kind: "found", result: result([{ status: "x" }]) }, { at, now: at + 6 * 60_000, refreshing: true }).find((r) => r.label === "Checked")?.value).toBe(
      "6 min ago (checking again…)",
    );
    expect(checkedAgo(at, at + 3 * 3_600_000)).toBe("3 h ago");
    // Not given: no row (the shape the tests above pin).
    expect(infoRows(b, { kind: "found", result: result([{ status: "x" }]) }).some((r) => r.label === "Checked")).toBe(false);
  });

  test("what it says when nothing was found or a connection is missing", () => {
    expect(stateMessage({ kind: "empty", result: result([]) }, bite(), "ORD-AB123456", null)).toBe("No order number ORD-AB123456 in shop / shop_v2.");
    expect(stateMessage({ kind: "error", error: { error: "x", code: "no_connection", connections: ["shop"] } }, bite(), "ORD-AB123456", "staging")).toBe(
      "Order numbers are looked up in shop, which the staging environment doesn't have.",
    );
  });
});

describe("the tab's lookup cache", () => {
  const found = (lookup = 0, rows: BiteLookupResult["rows"] = [{ status: "shipped" }]): LookupAnswer => ({
    result: { lookup, connection: "shop", database: "shop_v2", columns: ["status"], rows, more: false, ms: 9 },
  });

  test("the key: environment, definitions version, bite, lookup and value all count", () => {
    const base = { env: null, version: 3, bite: 1, value: "ORD-AB123456" };
    const k = lookupCacheKey(base);
    expect(lookupCacheKey({ ...base })).toBe(k);
    // The card's answer ("*") and one lookup's own are different answers.
    expect(lookupCacheKey({ ...base, lookup: 0 })).not.toBe(k);
    expect(lookupCacheKey({ ...base, lookup: 0 })).not.toBe(lookupCacheKey({ ...base, lookup: 1 }));
    for (const other of [{ env: "staging" }, { version: 4 }, { bite: 2 }, { value: "ORD-AB123457" }]) expect(lookupCacheKey({ ...base, ...other })).not.toBe(k);
    // No separator in a value can make two keys meet.
    expect(lookupCacheKey({ ...base, env: "a", value: "b" })).not.toBe(lookupCacheKey({ ...base, env: "a\u00003", value: "b" }));
  });

  test("ages: fresh for 5 minutes, then shown stale and asked again, gone after 30", () => {
    const at = 50_000;
    const entry = { at, answer: found() };
    expect(lookupFreshness(undefined, at)).toBe("miss");
    expect(lookupFreshness(entry, at)).toBe("fresh");
    expect(lookupFreshness(entry, at + LOOKUP_FRESH_MS - 1)).toBe("fresh");
    expect(lookupFreshness(entry, at + LOOKUP_FRESH_MS)).toBe("stale");
    expect(lookupFreshness(entry, at + LOOKUP_KEEP_MS - 1)).toBe("stale");
    expect(lookupFreshness(entry, at + LOOKUP_KEEP_MS)).toBe("miss");
    // Nothing found is an answer like any other.
    expect(lookupFreshness({ at, answer: found(0, []) }, at + 60_000)).toBe("fresh");
    // An error asking again won't change is kept like an answer; one that may pass, 30 s and never shown stale.
    expect(lookupFreshness({ at, answer: { error: { error: "x", code: "no_connection" } } }, at + 10 * 60_000)).toBe("stale");
    expect(lookupFreshness({ at, answer: { error: { error: "x", code: "timeout" } } }, at + LOOKUP_ERROR_MS - 1)).toBe("fresh");
    expect(lookupFreshness({ at, answer: { error: { error: "x", code: "failed" } } }, at + LOOKUP_ERROR_MS)).toBe("miss");
    expect(isLastingError("refused")).toBe(true);
    expect(isLastingError("busy")).toBe(false);
    // "Busy" is the server's limit, not an answer: never kept.
    expect(keepsAnswer({ error: { error: "x", code: "busy" } })).toBe(false);
    expect(keepsAnswer({ error: { error: "x", code: "timeout" } })).toBe(true);
    expect(keepsAnswer(found())).toBe(true);
  });

  test("what a card does: show what it may, ask only when nothing fresh and no request is going", () => {
    expect(lookupPlan("fresh", false)).toEqual({ show: true, ask: false });
    expect(lookupPlan("stale", false)).toEqual({ show: true, ask: true });
    expect(lookupPlan("stale", true)).toEqual({ show: true, ask: false });
    expect(lookupPlan("miss", false)).toEqual({ show: false, ask: true });
    expect(lookupPlan("miss", true)).toEqual({ show: false, ask: false });
  });

  test("five hovers of one value ask once (the cache's decisions, replayed)", () => {
    let entry: { at: number; answer: LookupAnswer } | undefined;
    let asked = 0;
    const t0 = 1_000;
    // Hovers a few seconds to a few minutes apart, the first left before its answer arrived: the request still lands.
    for (const now of [t0, t0 + 2_000, t0 + 30_000, t0 + 90_000, t0 + 4 * 60_000]) {
      if (lookupPlan(lookupFreshness(entry, now), false).ask) {
        asked++;
        entry = { at: now + 500, answer: found() };
      }
    }
    expect(asked).toBe(1);
    // Ten minutes on, the next hover shows the answer at once and checks it again in the background.
    expect(lookupPlan(lookupFreshness(entry, t0 + 10 * 60_000), false)).toEqual({ show: true, ask: true });
  });

  test("a later request's answer wins (Look up again), an earlier one never overwrites it", () => {
    expect(replacesEntry(undefined, 5)).toBe(true);
    expect(replacesEntry({ requestedAt: 5 }, 5)).toBe(true);
    expect(replacesEntry({ requestedAt: 5 }, 9)).toBe(true);
    expect(replacesEntry({ requestedAt: 9 }, 5)).toBe(false);
  });

  test("a full queue drops the oldest request nobody is watching, else the oldest", () => {
    expect(waitingToDrop([{ watched: true }, { watched: false }, { watched: false }])).toBe(1);
    expect(waitingToDrop([{ watched: false }, { watched: true }])).toBe(0);
    expect(waitingToDrop([{ watched: true }, { watched: true }])).toBe(0);
  });
});

describe("the expanded view", () => {
  const view = {
    lookups: [
      { connection: "shop", database: "", sql: "", fields: [{ column: "status", label: "Status" }, { column: "email", label: "Email" }], timeoutMs: 5000, available: true },
      { connection: "shop", database: "", sql: "", fields: [], timeoutMs: 5000, available: true },
    ],
  } as unknown as BiteView;

  test("every field: the configured ones first with their labels, then every other column", () => {
    const fields = allFields(view, { lookup: 0, columns: ["id", "email", "status", "notes", "region"] });
    expect(fields.map((f) => [f.column, f.label])).toEqual([["status", "Status"], ["email", "Email"], ["id", "id"], ["notes", "notes"], ["region", "region"]]);
    // Long text still spans its row.
    expect(fields.find((f) => f.column === "email")?.wide).toBe(true);
    // More than the card's twelve.
    const many = Array.from({ length: 18 }, (_, i) => `c${i}`);
    expect(allFields(view, { lookup: 1, columns: many })).toHaveLength(18);
    // A configured field the answer lacks is left out.
    expect(allFields(view, { lookup: 0, columns: ["status"] }).map((f) => f.column)).toEqual(["status"]);
  });

  test("the card's answer stands in for the one lookup that gave it", () => {
    const answer: LookupAnswer = { result: { lookup: 1, connection: "shop", database: "", columns: ["a"], rows: [{ a: 1 }], more: false, ms: 3 } };
    expect(answerForLookup(answer, 1)).toBe(answer);
    expect(answerForLookup(answer, 0)).toBeUndefined();
    expect(answerForLookup(undefined, 0)).toBeUndefined();
    // Nothing found tells nothing about one lookup alone (the card tried them all).
    expect(answerForLookup({ result: { ...(answer as { result: BiteLookupResult }).result, rows: [] } }, 1)).toBeUndefined();
    expect(answerForLookup({ error: { error: "x", code: "timeout" } }, 0)).toBeUndefined();
  });
});
