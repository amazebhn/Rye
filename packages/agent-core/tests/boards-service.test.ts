/**
 * Boards (docs/design/board.md): the store, the service's groups (all or nothing, undo), the layout on add and drag,
 * the agent's rule about the user's cards, the docked chat's server-owned board_id, delete and restore, and the routes.
 */
import { afterEach, describe, expect, test } from "bun:test";
import { existsSync, mkdtempSync, rmSync } from "node:fs";
import { join } from "node:path";
import { tmpdir } from "node:os";
import { Database } from "bun:sqlite";
import { BOARD_LINK_LABEL_CHARS, anyOverlap, boardStacks, coverFirst, hiddenInStacks, needsSource, readSections, sourcesOf, stackTitle } from "@rye/shared";
import { ChatStore, type ChatHistoryRecord } from "../src/chat/store.js";
import { BoardError, BoardsService, type ResultSource } from "../src/boards/service.js";
import { BoardStore, SCHEMA_VERSION } from "../src/boards/store.js";
import { boardRoutes } from "../src/boards/routes.js";

const cleanup: string[] = [];
afterEach(() => {
  for (const path of cleanup.splice(0)) rmSync(path, { recursive: true, force: true });
});

const RESULT: ResultSource = {
  label: "Orders by region",
  kind: "table",
  columns: ["region", "orders"],
  rows: [
    { region: "EU", orders: 120 },
    { region: "US", orders: 80 },
  ],
  createdAt: 1_000,
  origin: { tool: "sql_query_tool", connection: "shop", sql: "SELECT region, count(*) AS orders FROM orders GROUP BY 1" },
};

function setup() {
  const dir = mkdtempSync(join(tmpdir(), "rye-boards-"));
  cleanup.push(dir);
  const chats = new ChatStore(join(dir, "chats.db"), null, null);
  let clock = 10_000;
  const service = new BoardsService({
    dbPath: join(dir, "board.db"),
    now: () => (clock += 1),
    chats: {
      create: (boardId, title) => chats.createBoardChat({ id: `chat-${boardId}`, title, sessionId: `s-${boardId}`, messages: [], updatedAt: clock }, boardId)?.id ?? null,
      setBoard: (chatId, boardId) => void chats.setBoardId(chatId, boardId),
      exists: (chatId) => chats.get(chatId) !== null,
    },
    result: (id) => (id === "res_abc12345" ? RESULT : null),
  });
  chats.onRemoved = (id) => service.chatRemoved(id);
  return { dir, chats, service, dbPath: join(dir, "board.db") };
}

describe("off until used", () => {
  test("reading creates nothing; the first board creates board.db", () => {
    const { service, dbPath } = setup();
    expect(service.list()).toEqual([]);
    expect(service.boardForChat("x")).toBeNull();
    expect(() => service.get("b000000000000")).toThrow(BoardError);
    service.chatRemoved("whatever");
    expect(existsSync(dbPath)).toBe(false);
    service.create({ title: "Churn" });
    expect(existsSync(dbPath)).toBe(true);
  });

  test("the schema is versioned and additive", () => {
    const { service, dbPath } = setup();
    service.create({});
    const store = new BoardStore(dbPath);
    expect(store.schemaVersion()).toBe(SCHEMA_VERSION);
    expect(store.columns("cards")).toEqual(expect.arrayContaining(["number", "kind", "data", "source", "x", "y", "w", "h", "pinned", "created_by", "color"]));
    expect(store.columns("links")).toEqual(expect.arrayContaining(["from_x", "from_y", "to_x", "to_y"]));
    store.close();
  });

  test("a board.db from before colours opens and gets the column, every note yellow", () => {
    const { service, dbPath } = setup();
    const board = service.create({});
    service.apply(board.id, [{ op: "add", kind: "note", body: "old" }], { actor: "user" });
    service.close();
    const old = new BoardStore(dbPath);
    old.db.run("ALTER TABLE cards DROP COLUMN color");
    old.db.run("UPDATE meta SET value = '1' WHERE key = 'schema_version'");
    old.close();
    const again = new BoardStore(dbPath);
    expect(again.columns("cards")).toContain("color");
    again.close();
    expect(service.get(board.id).cards[0]).toMatchObject({ body: "old", color: "" });
  });

  test("a board.db from before notes with sources: old questions, findings and links are read as notes, sources and arrows, and nothing is rewritten", () => {
    const { service, dbPath } = setup();
    const board = service.create({});
    service.close();
    // Rows as schema 4 wrote them: no mark or label columns, old kinds and statuses.
    const old = new BoardStore(dbPath);
    old.db.run("ALTER TABLE cards DROP COLUMN mark");
    old.db.run("ALTER TABLE links DROP COLUMN label");
    old.db.run("UPDATE meta SET value = '4' WHERE key = 'schema_version'");
    const put = (n: number, kind: string, title: string, status: string, by = "rye") =>
      old.db.run(`INSERT INTO cards (board_id, number, kind, title, status, x, y, w, h, created_by, updated_by) VALUES (?, ?, ?, ?, ?, ?, 0, 280, 160, ?, ?)`, [board.id, n, kind, title, status, n * 400, by, by]);
    put(1, "question", "Why?", "open", "user");
    put(2, "finding", "EU leads", "supported");
    put(3, "result", "Orders", "");
    put(4, "finding", "Guess", "unsupported");
    put(5, "finding", "Wrong", "refuted");
    put(6, "question", "Done?", "answered", "user");
    old.db.run("UPDATE boards SET last_card_number = 6 WHERE id = ?", [board.id]);
    const ids = (old.db.query("SELECT id, number FROM cards WHERE board_id = ? ORDER BY number").all(board.id) as Array<{ id: number }>).map((r) => r.id);
    const link = (from: number, to: number, kind: string) => old.db.run("INSERT INTO links (board_id, from_card, to_card, kind) VALUES (?, ?, ?, ?)", [board.id, ids[from - 1], ids[to - 1], kind]);
    link(2, 3, "evidence");
    link(2, 1, "answers");
    link(4, 5, "relates");
    old.close();

    const store = new BoardStore(dbPath);
    expect(store.schemaVersion()).toBe(SCHEMA_VERSION);
    expect(store.columns("cards")).toContain("mark");
    expect(store.columns("links")).toContain("label");
    store.close();
    const detail = service.get(board.id);
    const by = (n: number) => detail.cards.find((c) => c.number === n)!;
    expect([1, 2, 3, 4, 5, 6].map((n) => [by(n).kind, by(n).mark])).toEqual([
      ["note", "question"],
      ["note", "claim"],
      ["result", ""],
      ["note", "claim"],
      ["note", "ruled-out"],
      ["note", "answered"],
    ]);
    // The old status is kept as it was written.
    expect(by(4).status).toBe("unsupported");
    expect(detail.links.map((l) => [l.kind, l.label])).toEqual([["source", ""], ["arrow", ""], ["arrow", ""]]);
    // "No source yet": the unsupported finding (no source), not the supported one, not the ruled-out one.
    expect(detail.cards.filter((c) => needsSource(c, detail.links)).map((c) => c.number)).toEqual([4]);
    const s = readSections(detail.cards, detail.links);
    expect(s.questions.map((q) => [q.card.number, q.answers.map((a) => a.number)])).toEqual([[1, [2]], [6, []]]);
    // The raw rows are unchanged by reading.
    const raw = new BoardStore(dbPath);
    expect((raw.db.query("SELECT kind, status, mark FROM cards WHERE number = 1 AND board_id = ?").get(board.id) as { kind: string; status: string; mark: string | null })).toEqual({ kind: "question", status: "open", mark: null });
    expect((raw.db.query("SELECT kind, label FROM links WHERE board_id = ? ORDER BY id").all(board.id) as Array<{ kind: string }>).map((r) => r.kind)).toEqual(["evidence", "answers", "relates"]);
    raw.close();
    // Changing an old card writes it as the note it is read as; undo puts the old row back exactly.
    service.apply(board.id, [{ op: "update", card: "c1", mark: "answered" }], { actor: "user" });
    expect(service.card(board.id, 1)).toMatchObject({ kind: "note", mark: "answered", status: "open" });
    service.undo(board.id, { actor: "user" });
    const back = new BoardStore(dbPath);
    expect(back.db.query("SELECT kind, status, mark FROM cards WHERE number = 1 AND board_id = ?").get(board.id)).toEqual({ kind: "question", status: "open", mark: null });
    back.close();
    // Linking an old pair again is no new link (evidence is a source).
    expect(service.apply(board.id, [{ op: "link", from: "c2", to: "c3", kind: "source" }], { actor: "rye" }).lines[0]).toMatch(/already linked/);
  });
});

describe("notes with sources", () => {
  test("marks: question, answered, claim, ruled out; only notes; undone like any change", () => {
    const { service } = setup();
    const board = service.create({});
    service.apply(board.id, [{ op: "add", kind: "note", body: "Why?", mark: "question" }, { op: "add", kind: "note", body: "Plain" }], { actor: "user" });
    expect(service.card(board.id, 1)!.mark).toBe("question");
    expect(service.card(board.id, 2)!.mark).toBe("");
    const before = service.get(board.id).revision;
    const res = service.apply(board.id, [{ op: "update", card: "c1", mark: "answered" }], { actor: "user" });
    expect(res.lines).toEqual(["Updated c1 (marked answered)."]);
    expect(res.revision).toBe(before + 1);
    service.apply(board.id, [{ op: "update", card: "c2", mark: "ruled out" }], { actor: "user" });
    expect(service.card(board.id, 2)!.mark).toBe("ruled-out");
    expect(() => service.apply(board.id, [{ op: "update", card: "c2", mark: "maybe" }], { actor: "user" })).toThrow(/mark is one of/);
    service.apply(board.id, [{ op: "add", kind: "text", body: "Heading" }], { actor: "user" });
    expect(() => service.apply(board.id, [{ op: "update", card: "c3", mark: "claim" }], { actor: "user" })).toThrow(/Only a note can be marked/);
    service.undo(board.id, { actor: "user" });
    service.undo(board.id, { actor: "user" });
    expect(service.card(board.id, 2)!.mark).toBe("");
    service.undo(board.id, { actor: "user" });
    expect(service.card(board.id, 1)!.mark).toBe("question");
  });

  test("an agent's note is a claim unless it says otherwise; it may tick the user's question answered but not rewrite it", () => {
    const { service } = setup();
    const board = service.create({});
    service.apply(board.id, [{ op: "add", kind: "note", body: "Why?", mark: "question" }], { actor: "user" });
    const res = service.apply(board.id, [{ op: "add", kind: "note", body: "EU leads" }, { op: "add", kind: "note", body: "todo", mark: "" }], { actor: "rye", agent: { pointed: new Set() } });
    expect(res.added.map((c) => c.mark)).toEqual(["claim", ""]);
    expect(service.apply(board.id, [{ op: "update", card: "c1", mark: "answered" }], { actor: "rye", agent: { pointed: new Set() } }).lines).toEqual(["Updated c1 (marked answered)."]);
    expect(() => service.apply(board.id, [{ op: "update", card: "c1", mark: "ruled-out" }], { actor: "rye", agent: { pointed: new Set() } })).toThrow(/the user's card/);
    expect(() => service.apply(board.id, [{ op: "update", card: "c1", body: "x", mark: "question" }], { actor: "rye", agent: { pointed: new Set() } })).toThrow(/the user's card/);
  });

  test("sources: a note cites cards; placed beside them; only a note cites; undone whole", () => {
    const { service } = setup();
    const board = service.create({});
    service.apply(board.id, [{ op: "add", kind: "note", body: "Q", mark: "question" }, { op: "add", kind: "result", title: "R", data: { result: { label: "R", columns: ["a"], rows: [{ a: 1 }], totalRows: 1, takenAt: 0 } } }], { actor: "user" });
    const res = service.apply(board.id, [{ op: "add", kind: "note", body: "A", links: [{ to: "c2", kind: "source" }, { to: "c1", kind: "arrow" }] }], { actor: "rye" });
    expect(res.lines).toEqual(["Added c3 (note, source c2, answers c1)."]);
    const d = service.get(board.id);
    const [q, r, a] = [1, 2, 3].map((n) => d.cards.find((c) => c.number === n)!);
    // Beside the question it answers and its source (the mean of right of the question and left of the result).
    expect(a.x).toBeGreaterThan(q.x);
    expect(sourcesOf(a, d.cards, d.links).map((c) => c.number)).toEqual([2]);
    expect(needsSource(a, d.links)).toBe(false);
    expect(() => service.apply(board.id, [{ op: "link", from: "c2", to: "c1", kind: "source" }], { actor: "user" })).toThrow(/Only a note cites/);
    service.apply(board.id, [{ op: "unlink", from: "c3", to: "c2" }], { actor: "rye" });
    expect(needsSource(service.get(board.id).cards.find((c) => c.number === 3)!, service.get(board.id).links)).toBe(true);
    expect(r.kind).toBe("result");
  });

  test("arrow labels: typed on any arrow, a link's is news for the agent, a free arrow's isn't; undone", () => {
    const { service } = setup();
    const board = service.create({});
    service.apply(board.id, [{ op: "add", kind: "note", body: "a" }, { op: "add", kind: "note", body: "b" }], { actor: "user" });
    service.apply(board.id, [{ op: "arrow", from: { card: 1 }, to: { card: 2 } }], { actor: "user" });
    const link = service.get(board.id).links[0];
    expect(link).toMatchObject({ kind: "arrow", label: "" });
    const rev = service.get(board.id).revision;
    const res = service.apply(board.id, [{ op: "label", arrow: link.id, label: "  because\n it does " }], { actor: "user" });
    expect(service.get(board.id).links[0].label).toBe("because it does");
    expect(res.revision).toBe(rev + 1);
    expect(service.history(board.id)[0].summary).toBe("Labelled an arrow");
    // A label is cut to its length.
    service.apply(board.id, [{ op: "label", arrow: link.id, label: "x".repeat(80) }], { actor: "user" });
    expect(service.get(board.id).links[0].label).toHaveLength(BOARD_LINK_LABEL_CHARS);
    service.undo(board.id, { actor: "user" });
    service.undo(board.id, { actor: "user" });
    expect(service.get(board.id).links[0].label).toBe("");
    // A free arrow's label is the user's drawing.
    service.apply(board.id, [{ op: "arrow", from: { card: 1 }, to: { x: 900, y: 900 } }], { actor: "user" });
    const free = service.get(board.id).arrows![0];
    const before = service.get(board.id).revision;
    service.apply(board.id, [{ op: "label", arrow: free.id, label: "see" }], { actor: "user" });
    expect(service.get(board.id).arrows![0].label).toBe("see");
    expect(service.get(board.id).revision).toBe(before);
    // The agent labels with the link op, never the label op.
    expect(() => service.apply(board.id, [{ op: "label", arrow: link.id, label: "x" }], { actor: "rye" })).toThrow(/Unknown operation "label"/);
  });
});

describe("sticky notes", () => {
  test("a note needs no title, only its text; other kinds still need one; an empty note is refused", () => {
    const { service } = setup();
    const board = service.create({});
    const note = service.apply(board.id, [{ op: "add", kind: "note", body: "EU churn **doubled**" }], { actor: "user" }).added[0];
    expect(note).toMatchObject({ kind: "note", title: "", body: "EU churn **doubled**", color: "" });
    expect(service.get(board.id).cards[0].title).toBe("");
    // An untitled chart still gets a title made up for it; an empty note nothing.
    expect(service.apply(board.id, [{ op: "add", kind: "chart", title: "", data: { chart: "{}" } }], { actor: "user" }).added[0].title).toBe("Chart");
    expect(() => service.apply(board.id, [{ op: "add", kind: "note", body: "  " }], { actor: "user" })).toThrow(/needs its text/);
    // Clearing a note's title is fine; a chart's isn't.
    service.apply(board.id, [{ op: "add", kind: "note", title: "Titled", body: "x" }], { actor: "user" });
    service.apply(board.id, [{ op: "update", card: "c3", title: "" }], { actor: "user" });
    expect(service.card(board.id, 3)!.title).toBe("");
    expect(() => service.apply(board.id, [{ op: "update", card: "c2", title: "" }], { actor: "user" })).toThrow(/can't be empty/);
    // History names an untitled note by its first line.
    expect(service.history(board.id).some((h) => h.summary)).toBe(true);
  });

  test("a text label: no title, its words required, no colour, history and the outline call it a text label", () => {
    const { service } = setup();
    const board = service.create({});
    const label = service.apply(board.id, [{ op: "add", kind: "text", body: "Pricing" }], { actor: "user" }).added[0];
    expect(label).toMatchObject({ kind: "text", title: "", body: "Pricing", color: "" });
    expect(service.history(board.id)[0].summary).toMatch(/text label/i);
    expect(() => service.apply(board.id, [{ op: "add", kind: "text", body: "  " }], { actor: "user" })).toThrow(/text label needs its text/);
    expect(() => service.apply(board.id, [{ op: "add", kind: "text", body: "x", color: "pink" }], { actor: "user" })).toThrow(/Only a note/);
    // Its title may be cleared like a note's.
    service.apply(board.id, [{ op: "update", card: "c1", title: "" }], { actor: "user" });
    expect(service.card(board.id, 1)!.title).toBe("");
    // It is sized as a label, not a note.
    expect(service.card(board.id, 1)!.h).toBeLessThan(100);
  });

  test("a note's colour is one of the five, only notes have one, and a colour alone isn't news to the agent", () => {
    const { service } = setup();
    const board = service.create({});
    service.apply(board.id, [{ op: "add", kind: "note", body: "n", color: "pink" }, { op: "add", kind: "link", title: "F", data: { link: { type: "url", ref: "https://example.com" } } }], { actor: "user" });
    expect(service.card(board.id, 1)!.color).toBe("pink");
    const before = service.get(board.id).revision;
    const res = service.apply(board.id, [{ op: "update", card: "c1", color: "blue" }], { actor: "user" });
    expect(service.card(board.id, 1)!.color).toBe("blue");
    expect(res.revision).toBe(before);
    expect(service.history(board.id)[0].summary).toMatch(/recoloured a note/i);
    expect(() => service.apply(board.id, [{ op: "update", card: "c1", color: "mauve" }], { actor: "user" })).toThrow(/one of yellow, pink/);
    expect(() => service.apply(board.id, [{ op: "update", card: "c2", color: "pink" }], { actor: "user" })).toThrow(/Only a note/);
    // Undone like any change.
    service.undo(board.id, { actor: "user" });
    expect(service.card(board.id, 1)!.color).toBe("pink");
  });

  test("one editing session is one undo group: saves join it, and ⌘Z takes the note away whole", () => {
    const { service } = setup();
    const board = service.create({});
    const first = service.apply(board.id, [{ op: "add", kind: "note", body: "E", at: { x: 100, y: 100 } }], { actor: "user" });
    const second = service.apply(board.id, [{ op: "update", card: "c1", body: "EU" }], { actor: "user", continueGroup: first.group });
    const third = service.apply(board.id, [{ op: "update", card: "c1", body: "EU churn" }], { actor: "user", continueGroup: second.group });
    expect(new Set([first.group, second.group, third.group]).size).toBe(1);
    const history = service.history(board.id);
    expect(history).toHaveLength(1);
    expect(history[0].summary).toBe("Added 1 card");
    // The agent hears of it once, as an added card with its latest text.
    const changes = service.changesSince(board.id, 0, "c");
    expect(changes.join("\n")).toContain('added c1 note "EU churn"');
    expect(changes.join("\n")).not.toContain("updated");
    service.undo(board.id, { actor: "user" });
    expect(service.get(board.id).cards).toHaveLength(0);
  });

  test("a group that isn't the user's latest any more isn't joined; a made-up group id isn't either", () => {
    const { service } = setup();
    const board = service.create({});
    const first = service.apply(board.id, [{ op: "add", kind: "note", body: "a" }], { actor: "user" });
    service.apply(board.id, [{ op: "add", kind: "note", body: "b" }], { actor: "user" });
    expect(service.apply(board.id, [{ op: "update", card: "c1", body: "aa" }], { actor: "user", continueGroup: first.group }).group).not.toBe(first.group);
    expect(service.apply(board.id, [{ op: "update", card: "c1", body: "aaa" }], { actor: "user", continueGroup: "g000000000000" }).group).not.toBe("g000000000000");
    // An agent's group is never the user's to join.
    const agent = service.apply(board.id, [{ op: "add", kind: "note", body: "c" }], { actor: "rye", chatId: "c" });
    expect(service.apply(board.id, [{ op: "update", card: "c3", body: "x" }], { actor: "user", continueGroup: agent.group, agent: undefined }).group).not.toBe(agent.group);
  });

  test("a note made and emptied in one session leaves no history at all", () => {
    const { service } = setup();
    const board = service.create({});
    const first = service.apply(board.id, [{ op: "add", kind: "note", body: "oops" }], { actor: "user" });
    const gone = service.apply(board.id, [{ op: "remove", card: "c1" }], { actor: "user", continueGroup: first.group });
    expect(gone.group).toBe(first.group);
    expect(service.get(board.id).cards).toHaveLength(0);
    expect(service.history(board.id)).toHaveLength(0);
    expect(service.undo(board.id, { actor: "user" }).group).toBeNull();
  });

  test("editing an existing note in one session is one change, undone to its old text", () => {
    const { service } = setup();
    const board = service.create({});
    service.apply(board.id, [{ op: "add", kind: "note", body: "one" }], { actor: "user" });
    service.move(board.id, [{ card: service.card(board.id, 1)!.id, x: 400, y: 400 }]);
    const a = service.apply(board.id, [{ op: "update", card: "c1", body: "two" }], { actor: "user" });
    service.apply(board.id, [{ op: "update", card: "c1", body: "three" }], { actor: "user", continueGroup: a.group });
    expect(service.history(board.id)[0].summary).toBe("Changed 1 card");
    service.undo(board.id, { actor: "user" });
    expect(service.card(board.id, 1)).toMatchObject({ body: "one", x: 400, y: 400 });
  });
});

describe("the docked chat", () => {
  test("creating a board creates its chat, with a server-owned board_id", () => {
    const { service, chats } = setup();
    const board = service.create({ title: "Churn" });
    expect(board.chatId).toBe(`chat-${board.id}`);
    expect(chats.get(board.chatId!)?.boardId).toBe(board.id);
    expect(chats.summaries()[0].boardId).toBe(board.id);
    expect(service.boardForChat(board.chatId)).toBe(board.id);
  });

  test("a client save can't set, change or clear board_id", () => {
    const { service, chats } = setup();
    const board = service.create({});
    const stored = chats.get(board.chatId!)!;
    chats.upsert({ ...stored, boardId: undefined, messages: [{ role: "user", content: "hi" }], baseRevision: stored.revision });
    expect(chats.get(board.chatId!)?.boardId).toBe(board.id);
    chats.upsert({ ...chats.get(board.chatId!)!, boardId: "b111111111111", baseRevision: chats.get(board.chatId!)!.revision });
    expect(chats.get(board.chatId!)?.boardId).toBe(board.id);
    // A plain chat can't dock itself in a board.
    chats.upsert({ id: "plain", title: "x", sessionId: "sp", updatedAt: 1, messages: [], boardId: board.id } as ChatHistoryRecord);
    expect(chats.get("plain")?.boardId).toBeUndefined();
    chats.upsertMany([{ id: "plain2", title: "y", sessionId: "sp2", updatedAt: 1, messages: [], boardId: board.id }]);
    expect(chats.get("plain2")?.boardId).toBeUndefined();
  });

  test("deleting the board keeps the chat as a plain chat; restoring docks it again", () => {
    const { service, chats } = setup();
    const board = service.create({});
    service.apply(board.id, [{ op: "add", kind: "note", title: "keep me" }], { actor: "user" });
    expect(service.remove(board.id).chatIds).toEqual([board.chatId!]);
    expect(chats.get(board.chatId!)).not.toBeNull();
    expect(chats.get(board.chatId!)?.boardId).toBeUndefined();
    expect(service.list()).toEqual([]);
    expect(service.boardForChat(board.chatId)).toBeNull();
    const back = service.restore(board.id);
    expect(back.cards.map((c) => c.title)).toEqual(["keep me"]);
    expect(chats.get(board.chatId!)?.boardId).toBe(board.id);
  });

  test("deleting the chat leaves the board and every card; a new chat can be started", () => {
    const { service, chats } = setup();
    const board = service.create({});
    service.apply(board.id, [{ op: "add", kind: "question", title: "Why?" }], { actor: "user" });
    chats.remove(board.chatId!);
    const after = service.get(board.id);
    expect(after.chatId).toBeNull();
    expect(after.cards).toHaveLength(1);
    // The id was deleted, so the store refuses it; a new chat needs a new id.
    expect(service.startChat(board.id).chatId).toBeNull();
  });
});

describe("cards and links", () => {
  test("a group is all or nothing, and card numbers aren't spent by a refused one", () => {
    const { service } = setup();
    const board = service.create({});
    expect(() =>
      service.apply(board.id, [
        { op: "add", kind: "question", title: "Q" },
        { op: "add", kind: "finding", title: "F", links: [{ to: "c9", kind: "evidence" }] },
      ], { actor: "rye" }),
    ).toThrow(/Operation 2 \(add\).*c9/);
    expect(service.get(board.id).cards).toHaveLength(0);
    const ok = service.apply(board.id, [{ op: "add", kind: "question", title: "Q" }], { actor: "rye" });
    expect(ok.added[0].number).toBe(1);
  });

  test("names given with `as` link cards made in the same call; the old kinds are still taken, as notes", () => {
    const { service } = setup();
    const board = service.create({});
    const res = service.apply(board.id, [
      { op: "add", kind: "question", title: "Where are orders?", as: "q" },
      { op: "add", kind: "result", title: "", resultId: "res_abc12345", as: "r" },
      { op: "add", kind: "finding", title: "EU leads", links: [{ to: "r", kind: "evidence" }, { to: "q", kind: "answers" }] },
      { op: "add", kind: "finding", title: "Guess" },
    ], { actor: "rye", chatId: "c" });
    const [question, result, finding, guess] = res.added;
    expect(result.title).toBe("Orders by region");
    expect(result.data.result?.rows).toHaveLength(2);
    expect(result.data.result?.origin?.sql).toContain("GROUP BY");
    expect([question, finding, guess].map((c) => [c.kind, c.mark])).toEqual([["note", "question"], ["note", "claim"], ["note", "claim"]]);
    const detail = service.get(board.id);
    expect(detail.links.map((l) => l.kind).sort()).toEqual(["arrow", "source"]);
    expect(detail.cards.filter((c) => needsSource(c, detail.links)).map((c) => c.number)).toEqual([4]);
    // Citing a source later takes "No source yet" away.
    service.apply(board.id, [{ op: "link", from: "c4", to: "c2", kind: "evidence" }], { actor: "rye" });
    const after = service.get(board.id);
    expect(after.cards.filter((c) => needsSource(c, after.links))).toEqual([]);
  });

  test("the agent gives no positions and no rows", () => {
    const { service } = setup();
    const board = service.create({});
    expect(() => service.apply(board.id, [{ op: "add", kind: "note", title: "n", at: { x: 5, y: 5 } }], { actor: "rye" })).toThrow(/position/);
    expect(() => service.apply(board.id, [{ op: "add", kind: "result", title: "r", data: { result: { label: "x", columns: ["a"], rows: [{ a: 1 }], totalRows: 1, takenAt: 1 } } }], { actor: "rye" })).toThrow(/resultId/);
  });

  test("the agent changes the user's cards only when the user pointed at them", () => {
    const { service } = setup();
    const board = service.create({});
    service.apply(board.id, [{ op: "add", kind: "note", title: "Mine" }], { actor: "user" });
    service.apply(board.id, [{ op: "add", kind: "note", title: "Agent's" }], { actor: "rye" });
    const mine = service.card(board.id, 1)!;
    const agent = { pointed: new Set<number>() };
    expect(() => service.apply(board.id, [{ op: "update", card: "c1", title: "Changed" }], { actor: "rye", agent })).toThrow(/user's card/);
    expect(() => service.apply(board.id, [{ op: "remove", card: "c1" }], { actor: "rye", agent })).toThrow(/user's card/);
    // Its own (or another agent's) are fine.
    service.apply(board.id, [{ op: "update", card: "c2", body: "more" }], { actor: "rye", agent });
    service.apply(board.id, [{ op: "update", card: "c1", title: "Changed" }], { actor: "rye", agent: { pointed: new Set([mine.id]) } });
    expect(service.card(board.id, 1)?.title).toBe("Changed");
  });

  test("new cards are placed without overlap, and a pinned card stays where the user left it", () => {
    const { service } = setup();
    const board = service.create({});
    service.apply(board.id, [
      { op: "add", kind: "question", title: "Q", as: "q" },
      { op: "add", kind: "finding", title: "F1", links: [{ to: "q", kind: "answers" }] },
      { op: "add", kind: "finding", title: "F2", links: [{ to: "q", kind: "answers" }] },
    ], { actor: "rye" });
    let cards = service.get(board.id).cards;
    expect(anyOverlap(cards)).toBe(false);
    // F1 sits right of the question it answers.
    expect(cards[1].x).toBeGreaterThan(cards[0].x + cards[0].w);
    // The user drags the question onto F1: it is pinned there and F1 moves away.
    const f1 = cards[1];
    const moved = service.move(board.id, [{ card: cards[0].id, x: f1.x + 20, y: f1.y + 10 }]);
    cards = service.get(board.id).cards;
    expect(cards[0]).toMatchObject({ x: f1.x + 20, y: f1.y + 10, pinned: true });
    expect(moved.moved.length).toBeGreaterThan(0);
    expect(anyOverlap(cards)).toBe(false);
    // More cards later never move it.
    service.apply(board.id, [{ op: "add", kind: "note", title: "N", links: [{ to: "c1", kind: "relates" }] }], { actor: "rye" });
    const after = service.get(board.id).cards;
    expect(after[0]).toMatchObject({ x: f1.x + 20, y: f1.y + 10 });
    expect(anyOverlap(after)).toBe(false);
  });

  test("moves don't change what the agent is told (revision) but do bump the version", () => {
    const { service } = setup();
    const board = service.create({});
    const added = service.apply(board.id, [{ op: "add", kind: "note", title: "N" }], { actor: "user" });
    const before = service.get(board.id);
    service.move(board.id, [{ card: added.added[0].id, x: 500, y: 500 }]);
    const after = service.get(board.id);
    expect(after.revision).toBe(before.revision);
    expect(after.version).toBeGreaterThan(before.version);
  });
});

describe("undo", () => {
  test("the user's ⌘Z undoes the user's latest change, never an agent's", () => {
    const { service } = setup();
    const board = service.create({});
    service.apply(board.id, [{ op: "add", kind: "note", title: "user note" }], { actor: "user" });
    service.apply(board.id, [{ op: "add", kind: "note", title: "agent note" }], { actor: "rye", chatId: "c" });
    const undone = service.undo(board.id, { actor: "user" });
    expect(undone.restored).toBe(1);
    expect(service.get(board.id).cards.map((c) => c.title)).toEqual(["agent note"]);
    // Nothing more of the user's to undo.
    expect(service.undo(board.id, { actor: "user" }).group).toBeNull();
  });

  test("an agent's call is undone whole from history; an edit undone puts the old text back", () => {
    const { service } = setup();
    const board = service.create({});
    service.apply(board.id, [{ op: "add", kind: "note", title: "N", body: "one" }], { actor: "user" });
    const call = service.apply(board.id, [
      { op: "update", card: "c1", body: "two" },
      { op: "add", kind: "question", title: "Q" },
    ], { actor: "rye", agent: { pointed: new Set([service.card(board.id, 1)!.id]) } });
    const history = service.history(board.id);
    expect(history[0]).toMatchObject({ group: call.group, actor: "rye", summary: "Added 1 card, changed 1 card" });
    service.undo(board.id, { group: call.group });
    const after = service.get(board.id);
    expect(after.cards.map((c) => [c.title, c.body])).toEqual([["N", "one"]]);
    expect(service.history(board.id).find((h) => h.group === call.group)?.undone).toBe(true);
    expect(() => service.undo(board.id, { group: call.group })).toThrow(/already undone/);
  });

  test("the context menu's link change (unlink then link, one group) is undone to the old kind", () => {
    const { service } = setup();
    const board = service.create({});
    service.apply(board.id, [
      { op: "add", kind: "note", title: "F" },
      { op: "add", kind: "note", title: "N" },
      { op: "link", from: "c1", to: "c2", kind: "arrow", label: "see" },
    ], { actor: "user" });
    service.apply(board.id, [{ op: "unlink", from: 1, to: 2 }, { op: "link", from: 1, to: 2, kind: "source" }], { actor: "user" });
    expect(service.get(board.id).links.map((l) => [l.kind, l.label])).toEqual([["source", ""]]);
    service.undo(board.id, { actor: "user" });
    expect(service.get(board.id).links.map((l) => [l.kind, l.label])).toEqual([["arrow", "see"]]);
  });

  test("a card added at the menu's point stays there, pinned", () => {
    const { service } = setup();
    const board = service.create({});
    service.apply(board.id, [{ op: "add", kind: "note", title: "A" }], { actor: "user" });
    const here = service.apply(board.id, [{ op: "add", kind: "note", title: "Here", at: { x: 0, y: 0 } }], { actor: "user" }).added[0];
    expect(here).toMatchObject({ x: 0, y: 0, pinned: true });
    const after = service.get(board.id);
    expect(after.cards.find((c) => c.title === "Here")).toMatchObject({ x: 0, y: 0 });
    expect(anyOverlap(after.cards.map((c) => ({ id: c.id, x: c.x, y: c.y, w: c.w, h: c.h, pinned: c.pinned })))).toBe(false);
  });

  test("a drag is undone to where the card was, unpinned", () => {
    const { service } = setup();
    const board = service.create({});
    const added = service.apply(board.id, [{ op: "add", kind: "note", title: "N" }], { actor: "user" }).added[0];
    service.move(board.id, [{ card: added.id, x: 900, y: 900 }]);
    service.undo(board.id, { actor: "user" });
    expect(service.card(board.id, 1)).toMatchObject({ x: added.x, y: added.y, pinned: false });
  });
});

describe("stacks", () => {
  function threeNotes() {
    const ctx = setup();
    const board = ctx.service.create({});
    ctx.service.apply(board.id, [
      { op: "add", kind: "note", body: "one" },
      { op: "add", kind: "note", body: "two" },
      { op: "add", kind: "note", body: "three" },
    ], { actor: "user" });
    return { ...ctx, board };
  }

  test("stacking piles cards onto one, on top, at its spot; layout only (version, not revision)", () => {
    const { service, board } = threeNotes();
    const before = service.get(board.id);
    const onto = before.cards.find((c) => c.number === 1)!;
    service.apply(board.id, [{ op: "stack", cards: [2, 3], onto: 1 }], { actor: "user" });
    const after = service.get(board.id);
    expect(after.revision).toBe(before.revision);
    expect(after.version).toBeGreaterThan(before.version);
    const stack = after.cards[0].stack;
    expect(stack).toMatch(/^s[0-9a-f]{12}$/);
    expect(after.cards.every((c) => c.stack === stack && c.x === onto.x && c.y === onto.y && c.pinned)).toBe(true);
    // Bottom to top: the card piled onto, then the ones put on it in order.
    expect([...after.cards].sort((a, b) => a.stackOrder - b.stackOrder).map((c) => c.number)).toEqual([1, 2, 3]);
    expect(service.history(board.id)[0].summary).toBe("Stacked cards");
  });

  test("a pile moves whole, and other cards settle round its top card only", () => {
    const { service, board } = threeNotes();
    service.apply(board.id, [{ op: "stack", cards: [2], onto: 1 }], { actor: "user" });
    const top = service.card(board.id, 2)!;
    service.move(board.id, [{ card: top.id, x: 2000, y: 2000 }]);
    expect(service.card(board.id, 1)).toMatchObject({ x: 2000, y: 2000 });
    expect(service.card(board.id, 2)).toMatchObject({ x: 2000, y: 2000 });
    const cards = service.get(board.id).cards.filter((c) => c.number !== 1);
    expect(anyOverlap(cards.map((c) => ({ id: c.id, x: c.x, y: c.y, w: c.w, h: c.h, pinned: c.pinned })))).toBe(false);
  });

  test("⌘Z undoes stacking and unstacking", () => {
    const { service, board } = threeNotes();
    const places = () => service.get(board.id).cards.map((c) => [c.number, c.x, c.y, c.stack]);
    const was = places();
    service.apply(board.id, [{ op: "stack", cards: [2, 3], onto: 1 }], { actor: "user" });
    const stacked = places();
    service.undo(board.id, { actor: "user" });
    expect(places()).toEqual(was);
    // Stacked again, then taken apart: the top keeps the spot, the rest are placed round it; ⌘Z piles them again.
    service.apply(board.id, [{ op: "stack", cards: [2, 3], onto: 1 }], { actor: "user" });
    service.apply(board.id, [{ op: "unstack", cards: [1, 2, 3] }], { actor: "user" });
    const apart = service.get(board.id).cards;
    expect(apart.every((c) => c.stack === "")).toBe(true);
    expect(apart.find((c) => c.number === 3)).toMatchObject({ x: stacked[0][1], y: stacked[0][2] });
    expect(anyOverlap(apart.map((c) => ({ id: c.id, x: c.x, y: c.y, w: c.w, h: c.h, pinned: c.pinned })))).toBe(false);
    service.undo(board.id, { actor: "user" });
    expect(new Set(service.get(board.id).cards.map((c) => c.stack)).size).toBe(1);
    expect(service.get(board.id).cards[0].stack).not.toBe("");
  });

  test("one card dragged out of the fan goes where it was dropped; a stack left with one card is no stack", () => {
    const { service, board } = threeNotes();
    service.apply(board.id, [{ op: "stack", cards: [2], onto: 1 }], { actor: "user" });
    service.apply(board.id, [{ op: "unstack", cards: [2], at: { x: 1500, y: 40 } }], { actor: "user" });
    expect(service.card(board.id, 2)).toMatchObject({ x: 1500, y: 40, pinned: true, stack: "" });
    expect(service.card(board.id, 1)!.stack).toBe("");
  });

  test("the agent can't stack or unstack", () => {
    const { service, board } = threeNotes();
    expect(() => service.apply(board.id, [{ op: "stack", cards: [2], onto: 1 }], { actor: "rye" })).toThrow(/Unknown operation "stack"/);
    expect(() => service.apply(board.id, [{ op: "unstack", cards: [2] }], { actor: "rye" })).toThrow(/Unknown operation "unstack"/);
    expect(() => service.apply(board.id, [{ op: "stack-name", card: 2, name: "x" }], { actor: "rye" })).toThrow(/Unknown operation "stack-name"/);
  });

  test("a stack's name: the cover's label by default, renamed on every card, layout only, undoable", () => {
    const { service, board } = threeNotes();
    service.apply(board.id, [{ op: "stack", cards: [2, 3], onto: 1 }], { actor: "user" });
    // Cover first: the last card piled on is the cover.
    const members = () => [...service.get(board.id).cards].sort(coverFirst);
    expect(members().every((c) => c.stackName === "")).toBe(true);
    expect(stackTitle(members())).toBe("three");
    const before = service.get(board.id);
    service.apply(board.id, [{ op: "stack-name", card: 3, name: "  Pricing   evidence " }], { actor: "user" });
    const after = service.get(board.id);
    expect(after.cards.every((c) => c.stackName === "Pricing evidence")).toBe(true);
    expect(stackTitle(members())).toBe("Pricing evidence");
    expect(after.revision).toBe(before.revision);
    expect(after.version).toBeGreaterThan(before.version);
    expect(service.history(board.id)[0].summary).toBe("Renamed a stack");
    // A card piled on later takes the name; one taken out loses it.
    service.apply(board.id, [{ op: "add", kind: "note", body: "four" }], { actor: "user" });
    service.apply(board.id, [{ op: "stack", cards: [4], onto: 1 }], { actor: "user" });
    expect(service.card(board.id, 4)!.stackName).toBe("Pricing evidence");
    service.apply(board.id, [{ op: "unstack", cards: [4], at: { x: 900, y: 0 } }], { actor: "user" });
    expect(service.card(board.id, 4)!.stackName).toBe("");
    // A card in no stack can't be named.
    expect(() => service.apply(board.id, [{ op: "stack-name", card: 4, name: "x" }], { actor: "user" })).toThrow(/isn't in a stack/);
    service.undo(board.id, { actor: "user" });
    expect(service.card(board.id, 4)!.stackName).toBe("Pricing evidence");
    // Undone: piling c4 on, adding it, then the rename: back to the default.
    service.undo(board.id, { actor: "user" });
    service.undo(board.id, { actor: "user" });
    service.undo(board.id, { actor: "user" });
    expect(members().filter((c) => c.stack).every((c) => c.stackName === "")).toBe(true);
    expect(stackTitle(members().filter((c) => c.stack))).toBe("three");
    // An empty name gives the default back.
    service.apply(board.id, [{ op: "stack-name", card: 1, name: "Temp" }], { actor: "user" });
    service.apply(board.id, [{ op: "stack-name", card: 1, name: "" }], { actor: "user" });
    expect(stackTitle(members().filter((c) => c.stack))).toBe("three");
  });

  test("reordering a stack: a card moved to a place, the first the cover; layout only, one undo group", () => {
    const { service, board } = threeNotes();
    service.apply(board.id, [{ op: "add", kind: "note", body: "four" }], { actor: "user" });
    service.apply(board.id, [{ op: "stack", cards: [2, 3, 4], onto: 1 }], { actor: "user" });
    const order = () => boardStacks(service.get(board.id).cards).values().next().value!.map((c) => c.number);
    const title = () => stackTitle(boardStacks(service.get(board.id).cards).values().next().value!);
    expect(order()).toEqual([4, 3, 2, 1]);
    expect(title()).toBe("four");
    const before = service.get(board.id);
    // c2 to the second place: the cover stays.
    service.apply(board.id, [{ op: "stack-order", card: 2, index: 1 }], { actor: "user" });
    expect(order()).toEqual([4, 2, 3, 1]);
    expect(service.history(board.id)[0].summary).toBe("Reordered a stack");
    const after = service.get(board.id);
    expect(after.revision).toBe(before.revision);
    expect(after.version).toBeGreaterThan(before.version);
    // Every card still on the pile's spot.
    expect(new Set(after.cards.map((c) => `${c.x},${c.y}`)).size).toBe(1);
    // c1 made the cover: it is drawn on the pile and names the stack.
    service.apply(board.id, [{ op: "stack-order", card: "c1", index: 0 }], { actor: "user" });
    expect(order()).toEqual([1, 4, 2, 3]);
    expect(title()).toBe("one");
    expect([...hiddenInStacks(service.get(board.id).cards)].length).toBe(3);
    expect(hiddenInStacks(service.get(board.id).cards).has(service.card(board.id, 1)!.id)).toBe(false);
    expect(service.history(board.id)[0].summary).toBe("Changed a stack's cover");
    // A place past the end is the last; the same place again changes nothing (no history).
    service.apply(board.id, [{ op: "stack-order", card: 4, index: 99 }], { actor: "user" });
    expect(order()).toEqual([1, 2, 3, 4]);
    const groups = service.history(board.id).length;
    service.apply(board.id, [{ op: "stack-order", card: 4, index: 3 }], { actor: "user" });
    expect(order()).toEqual([1, 2, 3, 4]);
    expect(service.history(board.id).length).toBe(groups);
    // ⌘Z undoes one drop at a time (the move that changed nothing left no group).
    service.undo(board.id, { actor: "user" });
    expect(order()).toEqual([1, 4, 2, 3]);
    service.undo(board.id, { actor: "user" });
    expect(order()).toEqual([4, 2, 3, 1]);
    expect(title()).toBe("four");
    service.undo(board.id, { actor: "user" });
    expect(order()).toEqual([4, 3, 2, 1]);
    // A name the user typed stays whatever the cover.
    service.apply(board.id, [{ op: "stack-name", card: 1, name: "Evidence" }], { actor: "user" });
    service.apply(board.id, [{ op: "stack-order", card: 1, index: 0 }], { actor: "user" });
    expect(title()).toBe("Evidence");
    // Not in a stack, or no place given: refused.
    service.apply(board.id, [{ op: "unstack", cards: [2], at: { x: 3000, y: 0 } }], { actor: "user" });
    expect(() => service.apply(board.id, [{ op: "stack-order", card: 2, index: 0 }], { actor: "user" })).toThrow(/isn't in a stack/);
    expect(() => service.apply(board.id, [{ op: "stack-order", card: 1, index: Number.NaN }], { actor: "user" })).toThrow(/Give the place/);
  });

  test("the agent can't reorder a stack", () => {
    const { service, board } = threeNotes();
    service.apply(board.id, [{ op: "stack", cards: [2], onto: 1 }], { actor: "user" });
    expect(() => service.apply(board.id, [{ op: "stack-order", card: 1, index: 0 }], { actor: "rye" })).toThrow(/Unknown operation "stack-order"/);
    expect(() => service.apply(board.id, [{ op: "stack-order", card: 1, index: 0 }], { actor: "agent-x" })).toThrow(/Unknown operation "stack-order"/);
    expect(boardStacks(service.get(board.id).cards).values().next().value!.map((c) => c.number)).toEqual([2, 1]);
  });

  test("a stack made before reordering shows the same cover, and a reorder writes it apart", () => {
    const { service, board, dir } = threeNotes();
    service.apply(board.id, [{ op: "stack", cards: [2, 3], onto: 1 }], { actor: "user" });
    // As the old code could leave it: c2 and c3 tied at the top (c3, the higher number, drawn on the pile).
    const db = new Database(join(dir, "board.db"));
    db.query("UPDATE cards SET stack_order = 5 WHERE number IN (2, 3)").run();
    db.close();
    const shown = () => boardStacks(service.get(board.id).cards).values().next().value!.map((c) => c.number);
    expect(shown()).toEqual([3, 2, 1]);
    service.apply(board.id, [{ op: "stack-order", card: 2, index: 0 }], { actor: "user" });
    expect(shown()).toEqual([2, 3, 1]);
    expect([...service.get(board.id).cards].sort((a, b) => a.number - b.number).map((c) => c.stackOrder)).toEqual([1, 3, 2]);
  });

  test("a stack's name with no label to fall back on is \"Stack\"", () => {
    expect(stackTitle([])).toBe("Stack");
    expect(stackTitle([{ title: "", body: "", stackName: "" }])).toBe("Stack");
    expect(stackTitle([{ title: "Q3 numbers", body: "", stackName: "" }, { title: "b", body: "", stackName: "" }])).toBe("Q3 numbers");
  });
});

describe("free arrows", () => {
  function twoCards() {
    const ctx = setup();
    const board = ctx.service.create({});
    ctx.service.apply(board.id, [
      { op: "add", kind: "finding", title: "F" },
      { op: "add", kind: "note", title: "N" },
    ], { actor: "user" });
    return { ...ctx, boardId: board.id };
  }

  test("an arrow with a free end is the user's drawing: in arrows, not links, and no revision", () => {
    const { service, boardId } = twoCards();
    const before = service.get(boardId);
    const r = service.apply(boardId, [{ op: "arrow", from: { card: 1 }, to: { x: 900.4, y: 40 } }], { actor: "user" });
    const after = service.get(boardId);
    expect(after.links).toEqual([]);
    expect(after.arrows).toEqual([expect.objectContaining({ from: { card: service.card(boardId, 1)!.id, x: 0, y: 0 }, to: { card: null, x: 900, y: 40 } })]);
    expect(after.revision).toBe(before.revision);
    expect(after.version).toBeGreaterThan(before.version);
    expect(service.history(boardId).find((h) => h.group === r.group)?.summary).toBe("Drew an arrow");
    // Two free points.
    service.apply(boardId, [{ op: "arrow", from: { x: 0, y: 0 }, to: { x: 100, y: 0 } }], { actor: "user" });
    expect(service.get(boardId).arrows).toHaveLength(2);
    expect(service.get(boardId).revision).toBe(before.revision);
  });

  test("both ends on cards is a link, exactly as the link op makes", () => {
    const { service, boardId } = twoCards();
    const before = service.get(boardId).revision;
    service.apply(boardId, [{ op: "arrow", from: { card: 2 }, to: { card: 1 }, kind: "evidence" }], { actor: "user" });
    const after = service.get(boardId);
    // An old kind given is read as today's (evidence: a source).
    expect(after.links).toEqual([expect.objectContaining({ kind: "source", label: "" })]);
    expect(after.arrows).toEqual([]);
    expect(after.revision).toBeGreaterThan(before);
  });

  test("attaching a free end links the cards (revision moves); detaching unlinks; undo puts each back", () => {
    const { service, boardId } = twoCards();
    service.apply(boardId, [{ op: "arrow", from: { card: 2 }, to: { x: 700, y: 700 } }], { actor: "user" });
    const arrowId = service.get(boardId).arrows![0].id;
    const rev0 = service.get(boardId).revision;
    service.apply(boardId, [{ op: "arrow-end", arrow: arrowId, end: "to", to: { card: 1 }, kind: "evidence" }], { actor: "user" });
    let b = service.get(boardId);
    expect(b.links).toEqual([expect.objectContaining({ id: arrowId, kind: "source" })]);
    expect(b.arrows).toEqual([]);
    expect(b.revision).toBeGreaterThan(rev0);
    const rev1 = b.revision;
    // Pulled off the card again: a free arrow once more.
    service.apply(boardId, [{ op: "arrow-end", arrow: arrowId, end: "to", to: { x: 10, y: 20 } }], { actor: "user" });
    b = service.get(boardId);
    expect(b.links).toEqual([]);
    expect(b.arrows![0].to).toEqual({ card: null, x: 10, y: 20 });
    expect(b.revision).toBeGreaterThan(rev1);
    service.undo(boardId, { actor: "user" });
    expect(service.get(boardId).links).toHaveLength(1);
    service.undo(boardId, { actor: "user" });
    b = service.get(boardId);
    expect(b.links).toEqual([]);
    expect(b.arrows![0].to).toEqual({ card: null, x: 700, y: 700 });
  });

  test("moving a free arrow shifts its free ends only, no revision; undo moves it back", () => {
    const { service, boardId } = twoCards();
    service.apply(boardId, [{ op: "arrow", from: { card: 1 }, to: { x: 500, y: 500 } }], { actor: "user" });
    const a = service.get(boardId).arrows![0];
    const rev = service.get(boardId).revision;
    const r = service.apply(boardId, [{ op: "arrow-move", arrow: a.id, dx: 30, dy: -10 }], { actor: "user" });
    const moved = service.get(boardId).arrows![0];
    expect(moved.from).toEqual(a.from);
    expect(moved.to).toEqual({ card: null, x: 530, y: 490 });
    expect(service.get(boardId).revision).toBe(rev);
    expect(service.history(boardId).find((h) => h.group === r.group)?.summary).toBe("Moved an arrow");
    service.undo(boardId, { actor: "user" });
    expect(service.get(boardId).arrows![0].to).toEqual({ card: null, x: 500, y: 500 });
    expect(service.get(boardId).revision).toBe(rev);
  });

  test("settling never moves a free point; moving a card carries the end on it", () => {
    const { service, boardId } = twoCards();
    service.apply(boardId, [{ op: "arrow", from: { card: 1 }, to: { x: 40, y: 40 } }], { actor: "user" });
    service.apply(boardId, [{ op: "add", kind: "note", title: "Third", at: { x: 40, y: 40 } }], { actor: "user" });
    service.move(boardId, [{ card: service.card(boardId, 1)!.id, x: 1200, y: 1200 }]);
    const a = service.get(boardId).arrows![0];
    expect(a.to).toEqual({ card: null, x: 40, y: 40 });
    expect(a.from.card).toBe(service.card(boardId, 1)!.id);
  });

  test("removing a free arrow is undoable and says nothing to the agent; a removed card hides arrows on it", () => {
    const { service, boardId } = twoCards();
    service.apply(boardId, [{ op: "arrow", from: { card: 1 }, to: { x: 40, y: 900 } }], { actor: "user" });
    const id = service.get(boardId).arrows![0].id;
    const rev = service.get(boardId).revision;
    const r = service.apply(boardId, [{ op: "arrow-remove", arrow: id }], { actor: "user" });
    expect(service.get(boardId).arrows).toEqual([]);
    expect(service.get(boardId).revision).toBe(rev);
    expect(service.history(boardId).find((h) => h.group === r.group)?.summary).toBe("Removed an arrow");
    service.undo(boardId, { actor: "user" });
    expect(service.get(boardId).arrows).toHaveLength(1);
    service.apply(boardId, [{ op: "remove", card: "c1" }], { actor: "user" });
    expect(service.get(boardId).arrows).toEqual([]);
    service.undo(boardId, { actor: "user" });
    expect(service.get(boardId).arrows).toHaveLength(1);
  });

  test("agents can't draw, move or remove arrows; bad ends are refused whole", () => {
    const { service, boardId } = twoCards();
    expect(() => service.apply(boardId, [{ op: "arrow", from: { card: 1 }, to: { x: 1, y: 1 } }], { actor: "rye" })).toThrow(BoardError);
    service.apply(boardId, [{ op: "arrow", from: { card: 1 }, to: { x: 1, y: 1 } }], { actor: "user" });
    const id = service.get(boardId).arrows![0].id;
    expect(() => service.apply(boardId, [{ op: "arrow-remove", arrow: id }], { actor: "rye" })).toThrow(BoardError);
    expect(() => service.apply(boardId, [{ op: "arrow", from: { card: 1 }, to: { card: 1 } }], { actor: "user" })).toThrow(/itself/);
    expect(() => service.apply(boardId, [{ op: "arrow", from: { x: Number.NaN, y: 0 }, to: { x: 1, y: 1 } } as never], { actor: "user" })).toThrow(BoardError);
    expect(() => service.apply(boardId, [{ op: "arrow-end", arrow: 999, end: "to", to: { x: 1, y: 1 } }], { actor: "user" })).toThrow(BoardError);
    expect(service.get(boardId).arrows).toHaveLength(1);
  });
});

describe("routes", () => {
  function app() {
    const ctx = setup();
    const r = boardRoutes(() => ctx.service);
    const req = (method: string, path: string, body?: unknown, headers: Record<string, string> = {}) =>
      r.request(`http://local${path}`, {
        method,
        headers: { ...(body === undefined ? {} : { "content-type": "application/json" }), ...headers },
        ...(body === undefined ? {} : { body: JSON.stringify(body) }),
      });
    return { ...ctx, req };
  }

  test("list, create, get, ops, move, undo, history, delete, restore", async () => {
    const { req, dbPath } = app();
    expect(await (await req("GET", "/")).json()).toEqual({ boards: [] });
    expect(existsSync(dbPath)).toBe(false);
    const board = (await (await req("POST", "/", { title: "Investigation" })).json()) as { id: string; chatId: string };
    expect(board.id).toMatch(/^b[0-9a-f]{12}$/);
    const ops = await req("POST", `/${board.id}/ops`, { ops: [{ op: "add", kind: "note", title: "N" }] });
    expect(ops.status).toBe(200);
    const detail = (await (await req("GET", `/${board.id}`)).json()) as { cards: Array<{ id: number }> };
    expect(detail.cards).toHaveLength(1);
    expect((await req("POST", `/${board.id}/move`, { moves: [{ card: detail.cards[0].id, x: 40, y: 40 }] })).status).toBe(200);
    expect((await req("POST", `/${board.id}/undo`, {})).status).toBe(200);
    const hist = (await (await req("GET", `/${board.id}/history`)).json()) as { history: unknown[] };
    expect(hist.history.length).toBeGreaterThan(0);
    expect((await req("PATCH", `/${board.id}`, { title: "Renamed" })).status).toBe(200);
    expect((await req("DELETE", `/${board.id}`)).status).toBe(200);
    expect((await req("GET", `/${board.id}`)).status).toBe(404);
    expect((await req("POST", `/${board.id}/restore`, {})).status).toBe(200);
    expect((await req("GET", `/${board.id}`)).status).toBe(200);
  });

  test("folders: a board's own field, set by its route, unfiled with its folder; nothing else moves", async () => {
    const ctx = setup();
    const folders = new Set(["f1", "f2"]);
    const r = boardRoutes(() => ctx.service, { folderExists: (id) => folders.has(id) });
    const post = (path: string, body: unknown, headers: Record<string, string> = {}) =>
      r.request(`http://local${path}`, { method: "POST", headers: { "content-type": "application/json", ...headers }, body: JSON.stringify(body) });
    // Asking to unfile a folder before any board creates nothing.
    expect(ctx.service.unfileFolder("f1")).toEqual([]);
    expect(existsSync(ctx.dbPath)).toBe(false);
    const board = ctx.service.create({ title: "Churn" });
    const before = ctx.service.get(board.id);
    const filed = await post(`/${board.id}/folder`, { folder_id: "f1" });
    expect(filed.status).toBe(200);
    expect(((await filed.json()) as { folderId?: string }).folderId).toBe("f1");
    const after = ctx.service.get(board.id);
    expect(after.folderId).toBe("f1");
    expect([after.version, after.updatedAt, after.revision]).toEqual([before.version, before.updatedAt, before.revision]);
    expect(ctx.service.list()[0].folderId).toBe("f1");
    // Its chat's record is untouched: the folder is the board's.
    expect(ctx.chats.get(board.chatId!)?.folderId).toBeUndefined();
    // An unknown folder, a bad value, another site: refused, nothing changes.
    expect((await post(`/${board.id}/folder`, { folder_id: "nope" })).status).toBe(400);
    expect((await post(`/${board.id}/folder`, { folder_id: 3 })).status).toBe(400);
    expect((await post(`/${board.id}/folder`, { folder_id: "f2" }, { origin: "https://evil.example" })).status).toBe(403);
    expect(ctx.service.get(board.id).folderId).toBe("f1");
    expect((await post(`/nosuchboard1/folder`, { folder_id: "f1" })).status).toBe(404);
    // Deleting the folder unfiles it; null unfiles too.
    expect(ctx.service.unfileFolder("f1")).toEqual([board.id]);
    expect(ctx.service.get(board.id).folderId).toBeUndefined();
    await post(`/${board.id}/folder`, { folder_id: "f2" });
    expect((await post(`/${board.id}/folder`, { folder_id: null })).status).toBe(200);
    expect(ctx.service.get(board.id).folderId).toBeUndefined();
  });

  test("writes take JSON from this machine only", async () => {
    const { req, service } = app();
    const board = service.create({});
    expect((await req("POST", "/", { title: "x" }, { origin: "https://evil.example" })).status).toBe(403);
    expect((await req("POST", `/${board.id}/ops`, { ops: [] }, { origin: "https://evil.example" })).status).toBe(403);
    const form = await req("POST", "/", undefined, { "content-type": "text/plain" });
    expect(form.status).toBe(415);
    expect((await req("DELETE", `/${board.id}`, undefined, { origin: "https://evil.example" })).status).toBe(403);
    expect(service.list()).toHaveLength(1);
    expect((await req("POST", "/", { title: "ok" }, { origin: "http://localhost:8080" })).status).toBe(200);
  });

  test("pinning copies a stored result with its SQL, or takes a reply's card as the user's", async () => {
    const { req, service } = app();
    const board = service.create({ title: "Pins" });
    const pinned = await req("POST", `/${board.id}/pin`, { resultId: "res_abc12345", sessionId: "s-other", chatId: "c-other" });
    expect(pinned.status).toBe(200);
    const card = service.get(board.id).cards[0];
    expect(card.kind).toBe("result");
    expect(card.data.result?.rows).toEqual(RESULT.rows);
    expect(card.data.result?.origin?.sql).toContain("GROUP BY");
    expect(card.source).toMatchObject({ via: "pin", chatId: "c-other" });
    expect(card.createdBy).toBe("user");
    const table = await req("POST", `/${board.id}/pin`, {
      card: { kind: "result", title: "From a reply", data: { result: { label: "t", columns: ["a"], rows: [{ a: "1" }], totalRows: 1, takenAt: 5 } } },
      chatId: "c-other",
      chatTitle: "Other chat",
    });
    expect(table.status).toBe(200);
    const cards = service.get(board.id).cards;
    expect(cards).toHaveLength(2);
    expect(anyOverlap(cards.map((c) => ({ id: c.id, x: c.x, y: c.y, w: c.w, h: c.h, pinned: c.pinned })))).toBe(false);
    expect(cards[1].source.chatTitle).toBe("Other chat");
    // An expired result is refused and adds nothing.
    expect((await req("POST", `/${board.id}/pin`, { resultId: "res_gone0000", sessionId: "s" })).status).toBeGreaterThanOrEqual(400);
    expect(service.get(board.id).cards).toHaveLength(2);
  });

  test("refusals are {error, code} and change nothing", async () => {
    const { req, service } = app();
    const board = service.create({});
    const res = await req("POST", `/${board.id}/ops`, { ops: [{ op: "add", kind: "note", title: "a" }, { op: "remove", card: "c40" }] });
    expect(res.status).toBe(404);
    expect(((await res.json()) as { code: string }).code).toBe("not_found");
    expect(service.get(board.id).cards).toHaveLength(0);
    expect((await req("GET", "/not-a-board")).status).toBe(404);
  });

  test("pinning copies the item and leaves the source chat a plain chat", async () => {
    const { req, chats, service } = app();
    const source: ChatHistoryRecord = { id: "chat-src", title: "Orders", sessionId: "s-src", messages: [{ role: "user", content: "hi" }], updatedAt: 5 };
    chats.upsert(source);
    const board = service.create({ title: "Evidence" });
    expect((await req("POST", `/${board.id}/pin`, { resultId: "res_abc12345", sessionId: "s-src", chatId: "chat-src" })).status).toBe(200);
    expect((await req("POST", `/${board.id}/pin`, { card: { kind: "note", title: "", body: "from the chat" }, chatId: "chat-src" })).status).toBe(200);
    expect(chats.get("chat-src")!.boardId).toBeUndefined();
    expect(service.boardForChat("chat-src")).toBeNull();
    expect(service.get(board.id).chatId).toBe(board.chatId);
    expect(chats.boardLinks()).toEqual([{ id: board.chatId!, boardId: board.id }]);
  });
});

describe("repairing chats docked in a board that isn't theirs", () => {
  const plain = (id: string): ChatHistoryRecord => ({ id, title: id, sessionId: `s-${id}`, messages: [{ role: "user", content: "hi" }], updatedAt: 5 });

  test("only the board's own chat keeps board_id; others become plain chats, nothing deleted, once", () => {
    const { chats, service, dir } = setup();
    const lines: string[] = [];
    const board = service.create({ title: "Evidence" });
    const gone = service.create({ title: "Old" });
    service.remove(gone.id);
    for (const id of ["chat-a", "chat-b", "chat-c", "chat-d"]) chats.upsert(plain(id));
    // As something left them: a chat docked in the board, one also recorded beside its own chat, one in a deleted
    // board, one in no board.
    chats.setBoardId("chat-a", board.id);
    chats.setBoardId("chat-b", gone.id);
    chats.setBoardId("chat-c", "b0123456789ab");
    chats.setBoardId("chat-d", board.id);
    service.store()!.addChat(board.id, "chat-d", 99_999);
    expect(service.boardForChat("chat-d")).toBe(board.id);
    const logged = new BoardsService({ dbPath: join(dir, "board.db"), chats: { create: () => null, setBoard: (c, b) => void chats.setBoardId(c, b), exists: (c) => chats.get(c) !== null }, log: (l) => lines.push(l) });
    const out = logged.repairChatLinks(chats.boardLinks());
    expect(out.detached.map((d) => d.chatId).sort()).toEqual(["chat-a", "chat-b", "chat-c", "chat-d"]);
    expect(out.unrecorded).toEqual([{ chatId: "chat-d", boardId: board.id }]);
    expect(chats.boardLinks()).toEqual([{ id: board.chatId!, boardId: board.id }]);
    expect(logged.boardForChat("chat-d")).toBeNull();
    expect(logged.get(board.id).chatId).toBe(board.chatId);
    for (const id of ["chat-a", "chat-b", "chat-c", "chat-d"]) expect(chats.get(id)!.messages).toHaveLength(1);
    expect(lines.filter((l) => l.includes("plain chat again"))).toHaveLength(4);
    // The deleted board still has its own chat recorded: restoring it docks that chat again, and only that one.
    logged.restore(gone.id);
    expect(chats.get(gone.chatId!)!.boardId).toBe(gone.id);
    expect(chats.get("chat-b")!.boardId).toBeUndefined();
    // Remembered: a second run changes nothing, even for a chat docked wrongly since.
    chats.setBoardId("chat-a", board.id);
    expect(logged.repairChatLinks(chats.boardLinks()).detached).toEqual([]);
    expect(chats.get("chat-a")!.boardId).toBe(board.id);
    logged.close();
  });

  test("a board that records no chat keeps a lone claimant and records it; several claimants all go", () => {
    const { chats, service, dbPath } = setup();
    const one = service.create({ title: "One" });
    const two = service.create({ title: "Two" });
    const db = new Database(dbPath);
    db.query("DELETE FROM board_chats").run();
    db.close();
    service.close();
    for (const id of ["chat-x", "chat-y"]) chats.upsert(plain(id));
    chats.setBoardId("chat-x", two.id);
    chats.setBoardId("chat-y", two.id);
    const out = service.repairChatLinks(chats.boardLinks());
    expect(out.recorded).toEqual([one.chatId!]);
    expect(service.get(one.id).chatId).toBe(one.chatId);
    expect(chats.get(one.chatId!)!.boardId).toBe(one.id);
    expect(out.detached.map((d) => d.chatId).sort()).toEqual([two.chatId!, "chat-x", "chat-y"].sort());
    expect(service.get(two.id).chatId).toBeNull();
  });

  test("without board.db every link is cleared and no board.db is made", () => {
    const { chats, service, dbPath } = setup();
    chats.upsert(plain("chat-z"));
    chats.setBoardId("chat-z", "b0123456789ab");
    expect(service.repairChatLinks(chats.boardLinks()).detached).toEqual([{ chatId: "chat-z", boardId: "b0123456789ab" }]);
    expect(chats.get("chat-z")!.boardId).toBeUndefined();
    expect(existsSync(dbPath)).toBe(false);
  });
});
