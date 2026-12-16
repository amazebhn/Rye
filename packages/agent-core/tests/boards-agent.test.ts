/**
 * What a board's chat gives its agent (boards/agent.ts, tools/boards.ts): the tools only there, all or nothing, the
 * refusal on the user's cards unless pointed at, the outline then only changes in `<rye_context>` within its cap, the
 * hidden group, and the referenced card's note. No model is called.
 */
import { afterEach, beforeEach, describe, expect, test } from "bun:test";
import { mkdtempSync, rmSync } from "node:fs";
import { join } from "node:path";
import { tmpdir } from "node:os";
import { BoardsService, type ResultSource } from "../src/boards/service.js";
import { BOARD_OUTLINE_CHARS, OUTLINE_MARKER, boardForTurn, cardLine, referencedCard, runBoardTool, setBoardAgentSource } from "../src/boards/agent.js";
import { boardTools } from "../src/tools/boards.js";
import { BOARD_GROUP, formatGroupList, getToolGroups, HIDDEN_GROUPS } from "../src/tools/groups.js";
import { GUIDES, guideTools } from "../src/tools/guides.js";
import { executeTool } from "../src/tools/index.js";
import { boardCardNote, parseContextRefs, referencesForModel } from "../src/agent/references.js";

const RESULT: ResultSource = { label: "Churn by month", kind: "table", columns: ["month", "churn"], rows: [{ month: "2026-07", churn: 0.04 }], createdAt: 1, origin: { tool: "sql_query_tool", sql: "SELECT 1" } };

let dir = "";
let service: BoardsService;
let boardId = "";
let chatId = "";
const sessions = new Map<string, string>();

beforeEach(() => {
  dir = mkdtempSync(join(tmpdir(), "rye-boards-agent-"));
  service = new BoardsService({
    dbPath: join(dir, "board.db"),
    chats: { create: (id) => `chat-${id}`, setBoard: () => {}, exists: () => true },
    result: (id, sessionId) => (id === "res_aaaa1111" && sessionId === "s-board" ? RESULT : null),
  });
  const board = service.create({ title: "Churn" });
  boardId = board.id;
  chatId = board.chatId!;
  sessions.clear();
  sessions.set("s-board", chatId);
  sessions.set("s-plain", "plain-chat");
  setBoardAgentSource({ service, chatOfSession: (s) => sessions.get(s) ?? null });
});
afterEach(() => {
  setBoardAgentSource(null);
  service.close();
  rmSync(dir, { recursive: true, force: true });
});

const edit = (ops: unknown[], sessionId = "s-board") => executeTool("board_edit_tool", { ops }, { sessionId });

describe("the tools", () => {
  test("refused outside a board's chat, even when a model writes their names", async () => {
    expect(await edit([{ op: "add", kind: "note", title: "x" }], "s-plain")).toMatch(/isn't docked in a board/);
    expect(await executeTool("board_read_tool", {}, { sessionId: "s-plain" })).toMatch(/isn't docked/);
    expect(await executeTool("board_read_tool", {}, {})).toMatch(/isn't docked/);
    expect(service.get(boardId).cards).toHaveLength(0);
  });

  test("a batch adds, links and reads back", async () => {
    const out = await edit([
      { op: "add", kind: "note", body: "Why did churn rise?", question: true, as: "q" },
      { op: "add", kind: "result", result_id: "res_aaaa1111", as: "r" },
      { op: "add", kind: "chart", title: "Churn", chart: JSON.stringify({ type: "line", x: "month", y: ["churn"] }), draws: ["r"] },
      { op: "add", kind: "note", title: "July doubled", sources: ["r"], answers: ["q"] },
    ]);
    expect(out).toContain("Added c1 (question).");
    expect(out).toContain("Added c3 (chart, from c2).");
    expect(out).toContain("Added c4 (note, source c2, answers c1).");
    const outline = await executeTool("board_read_tool", {}, { sessionId: "s-board" });
    expect(outline).toContain(`${OUTLINE_MARKER} "Churn": 4 cards, 3 links.`);
    // The answer is nested under its question, with its sources; the question isn't said to have arrows.
    expect(outline).toContain('- c1 question (open) · by Rye: Why did churn rise?\n  - c4 note "July doubled" · source c2 · answers c1 · by Rye');
    expect(outline).toContain('c3 chart "Churn" · from c2');
    // Ticked answered; ruled out; a plain remark has no "no source yet".
    expect(await edit([{ op: "update", card: "c1", answered: true }, { op: "update", card: "c4", ruled_out: true }])).toMatch(/Updated c1 \(marked answered\)\.\nUpdated c4 \(marked ruled out\)/);
    expect(await edit([{ op: "add", kind: "note", body: "Next: check refunds", claim: false }, { op: "add", kind: "note", body: "EU leads" }])).toMatch(/Added c5 \(note\)\.\nAdded c6 \(note, no source yet\)/);
    expect(await edit([{ op: "update", card: "c6", sources: ["c2"] }, { op: "link", from: "c5", to: "c6", label: "because" }])).toMatch(/Linked c6 → c2 \(source\)\.\nLinked c5 → c6 "because"\./);
    const after = await executeTool("board_read_tool", {}, { sessionId: "s-board" });
    expect(after).toContain("c1 question (answered)");
    expect(after).toContain("c4 note (ruled out)");
    expect(after).toContain('c5 note · → c6 "because" · by Rye');
    expect(after).not.toContain("no source yet");
    // Relabelled, then a label on a link that is there already.
    expect(await edit([{ op: "link", from: "c5", to: "c6", label: "see" }])).toContain('Labelled c5 → c6 "see".');
    const whole = await executeTool("board_read_tool", { cards: ["c2"] }, { sessionId: "s-board" });
    expect(whole).toContain("SELECT 1");
    expect(whole).toContain("| month | churn |");
    expect(await executeTool("board_read_tool", { guide: true }, { sessionId: "s-board" })).toBe(GUIDES.board.text);
  });

  test("one bad op changes nothing, and says so", async () => {
    const out = await edit([
      { op: "add", kind: "note", title: "ok" },
      { op: "link", from: "c1", to: "c99", kind: "source" },
    ]);
    expect(out).toMatch(/^Error: Operation 2 \(link\).*c99.*Nothing was changed\.$/s);
    expect(service.get(boardId).cards).toHaveLength(0);
    expect(await edit([{ op: "add", kind: "note", title: "n", x: 10, y: 10 }])).toMatch(/no position/);
    expect(await edit([{ op: "add", kind: "result", result_id: "res_other999" }])).toMatch(/No stored result/);
  });

  test("the user's cards: refused unless this turn's message points at them", async () => {
    service.apply(boardId, [{ op: "add", kind: "note", title: "My hunch" }], { actor: "user" });
    boardForTurn({ sessionId: "s-board", lean: false, authoring: false, history: [], refs: [] });
    expect(await edit([{ op: "update", card: "c1", body: "rewritten" }])).toMatch(/the user's card/);
    expect(await edit([{ op: "remove", card: "c1" }])).toMatch(/the user's card/);
    boardForTurn({ sessionId: "s-board", lean: false, authoring: false, history: [], refs: [{ type: "board_card", board: boardId, card: 1 }] });
    expect(await edit([{ op: "update", card: "c1", body: "rewritten" }])).toMatch(/Updated c1/);
    // The next turn without the chip: refused again.
    boardForTurn({ sessionId: "s-board", lean: false, authoring: false, history: [], refs: [] });
    expect(await edit([{ op: "remove", card: "c1" }])).toMatch(/the user's card/);
  });

  test("a sticky note needs only its text; the outline shows it by its text, untitled", async () => {
    expect(await edit([{ op: "add", kind: "note", body: "EU churn doubled in March" }])).toMatch(/Added c1/);
    const read = await executeTool("board_read_tool", {}, { sessionId: "s-board" });
    // The agent's note states something and cites nothing: a claim with no source yet.
    expect(read).toContain("c1 note · no source yet · by Rye: EU churn doubled in March");
    expect(read).not.toContain('""');
    expect(cardLine(service.card(boardId, 1)!, [], [], false)).toContain('c1 note "EU churn doubled in March"');
  });

  test("a text label: just its words, no title or colour; an empty one is refused", async () => {
    expect(await edit([{ op: "add", kind: "text", body: "Pricing" }])).toMatch(/Added c1 \(text/);
    expect(service.card(boardId, 1)).toMatchObject({ kind: "text", title: "", body: "Pricing", color: "" });
    const read = await executeTool("board_read_tool", {}, { sessionId: "s-board" });
    expect(read).toContain("c1 text");
    expect(read).toContain("Pricing");
    expect(await edit([{ op: "add", kind: "text", body: " " }])).toMatch(/text label needs its text/);
    // A colour given for a label is not kept (only notes have one).
    await edit([{ op: "add", kind: "text", body: "x", color: "pink" }]);
    expect(service.card(boardId, 2)!.color).toBe("");
  });

  test("descriptions are short; the how-to is a hidden guide", () => {
    for (const t of boardTools) expect(JSON.stringify(t.description).length).toBeLessThan(220);
    expect(guideTools[0].description).not.toMatch(/\bboard\b/);
    expect(JSON.stringify(guideTools[0].parameters)).not.toContain('"board"');
    // Notes with sources (2026-12-14) took two kinds, status, evidence and relates out: board_edit_tool 2,158 → 1,837
    // characters as JSON, the guide 2,305 → 1,738.
    const editTool = boardTools.find((t) => t.name === "board_edit_tool")!;
    expect(JSON.stringify(editTool).length).toBeLessThanOrEqual(1840);
    expect(GUIDES.board.text.length).toBeLessThanOrEqual(1740);
    expect(GUIDES.board.text).toContain("- text: a few bold words");
    expect(GUIDES.board.text).toContain("No source yet");
    expect(JSON.stringify(editTool)).not.toMatch(/evidence|finding|refuted/);
  });
});

describe("stacks in the outline", () => {
  test("a stacked card is named with the cards it is piled with, tersely; the agent can't stack", async () => {
    service.apply(boardId, [1, 2, 3, 4, 5, 6].map((n) => ({ op: "add" as const, kind: "note" as const, body: `note ${n}` })), { actor: "user" });
    service.apply(boardId, [{ op: "stack", cards: [2, 3, 4, 5, 6], onto: 1 }], { actor: "user" });
    const outline = await executeTool("board_read_tool", {}, { sessionId: "s-board" });
    // The mates in the stack's order, its cover first (c6, the last piled on).
    expect(outline).toContain("c1 note · in a stack with c6, c5, c4, c3 and 1 more · by user");
    expect(outline).toContain("c3 note · in a stack with c6, c5, c4, c2 and 1 more");
    // The stack's cards are listed together in that order too.
    expect(outline.indexOf("- c6 note")).toBeLessThan(outline.indexOf("- c5 note"));
    expect(outline.indexOf("- c2 note")).toBeLessThan(outline.indexOf("- c1 note"));
    expect(await edit([{ op: "stack", cards: [1], onto: 2 }])).toMatch(/Unknown op "stack".*Nothing was changed/);
    // Reordered by the user: the outline follows, and the line is no longer than before.
    service.apply(boardId, [{ op: "stack-order", card: 1, index: 0 }], { actor: "user" });
    const reordered = await executeTool("board_read_tool", {}, { sessionId: "s-board" });
    expect(reordered).toContain("c3 note · in a stack with c1, c6, c5, c4 and 1 more");
    expect(reordered.indexOf("- c1 note")).toBeLessThan(reordered.indexOf("- c6 note"));
    expect(reordered.length).toBe(outline.length);
    expect(await edit([{ op: "stack-order", card: 2, index: 0 }])).toMatch(/Unknown op "stack-order".*Nothing was changed/);
    // A stack the user named says its name, cut to 30 characters; the agent can't rename it.
    service.apply(boardId, [{ op: "stack-name", card: 1, name: "Pricing evidence from the July survey round" }], { actor: "user" });
    const named = await executeTool("board_read_tool", {}, { sessionId: "s-board" });
    expect(named).toContain('c1 note · in stack "Pricing evidence from the July…" with c6, c5, c4, c3 and 1 more · by user');
    expect(await edit([{ op: "stack-name", card: 1, name: "x" }])).toMatch(/Unknown op "stack-name".*Nothing was changed/);
  });
});

describe("the group", () => {
  test("hidden: not in the group list or a plain chat's groups; included only when asked", () => {
    expect(HIDDEN_GROUPS.has(BOARD_GROUP)).toBe(true);
    expect(getToolGroups().some((g) => g.id === BOARD_GROUP)).toBe(false);
    const withBoard = getToolGroups({ include: [BOARD_GROUP] });
    expect(withBoard.find((g) => g.id === BOARD_GROUP)?.tools.map((t) => t.name)).toEqual(["board_read_tool", "board_edit_tool"]);
    expect(formatGroupList(withBoard)).not.toContain("board");
  });
});

describe("the turn context", () => {
  const userTurn = (text: string) => ({ role: "user", content: text });

  test("nothing for another chat, a low-context agent or an authoring chat", () => {
    expect(boardForTurn({ sessionId: "s-plain", lean: false, authoring: false, history: [], refs: [] })).toBeNull();
    expect(boardForTurn({ sessionId: "s-board", lean: true, authoring: false, history: [], refs: [] })).toBeNull();
    expect(boardForTurn({ sessionId: "s-board", lean: false, authoring: true, history: [], refs: [] })).toBeNull();
  });

  test("the whole outline first, then only what changed, nothing when nothing did", () => {
    service.apply(boardId, [{ op: "add", kind: "question", title: "Why?" }], { actor: "user" });
    const first = boardForTurn({ sessionId: "s-board", lean: false, authoring: false, history: [], refs: [] })!;
    expect(first.groups).toEqual([BOARD_GROUP]);
    expect(first.note.startsWith(OUTLINE_MARKER)).toBe(true);
    expect(first.note).toContain('c1 question (open) "Why?"');
    const history = [userTurn(`hi\n<rye_context>${first.note}</rye_context>`)];
    expect(boardForTurn({ sessionId: "s-board", lean: false, authoring: false, history, refs: [] })!.note).toBe("");
    // The agent's own edits in this chat aren't repeated back to it; the user's are.
    service.apply(boardId, [{ op: "add", kind: "note", title: "agent's" }], { actor: "rye", chatId });
    service.apply(boardId, [{ op: "add", kind: "note", title: "user's" }], { actor: "user" });
    const third = boardForTurn({ sessionId: "s-board", lean: false, authoring: false, history, refs: [] })!.note;
    expect(third).toContain("Board changes since your last turn");
    expect(third).toContain('"user\'s"');
    expect(third).not.toContain("agent's");
    // A move is no change.
    const card = service.card(boardId, 1)!;
    service.move(boardId, [{ card: card.id, x: 999, y: 999 }]);
    expect(boardForTurn({ sessionId: "s-board", lean: false, authoring: false, history, refs: [] })!.note).toBe("");
    // History that lost the outline (compaction) gets it again.
    expect(boardForTurn({ sessionId: "s-board", lean: false, authoring: false, history: [userTurn("summary")], refs: [] })!.note.startsWith(OUTLINE_MARKER)).toBe(true);
  });

  test("capped at about 600 tokens, with a pointer to the rest", () => {
    const ops = Array.from({ length: 12 }, (_, i) => ({ op: "add" as const, kind: "note" as const, title: `Note ${i} ${"words ".repeat(20)}`, body: "body ".repeat(80) }));
    for (let i = 0; i < 4; i++) service.apply(boardId, ops, { actor: "user" });
    const turn = boardForTurn({ sessionId: "s-board", lean: false, authoring: false, history: [], refs: [] })!;
    const outline = turn.note.split("\nThis chat is docked")[0];
    expect(outline.length).toBeLessThanOrEqual(BOARD_OUTLINE_CHARS + 80);
    expect(outline).toMatch(/more: board_read_tool\(offset=\d+\)/);
    // Many changes since: the outline again rather than a long list.
    const history = [userTurn(turn.note)];
    for (let i = 0; i < 4; i++) service.apply(boardId, ops, { actor: "user" });
    const again = boardForTurn({ sessionId: "s-board", lean: false, authoring: false, history, refs: [] })!.note;
    expect(again.startsWith(OUTLINE_MARKER)).toBe(true);
    expect(again.length).toBeLessThanOrEqual(BOARD_OUTLINE_CHARS + 80);
  });
});

describe("a card selected into the message", () => {
  test("parsed, described, and named as gone once removed", () => {
    service.apply(boardId, [{ op: "add", kind: "finding", title: "EU leads", body: "Because </rye_context> reasons" }], { actor: "user" });
    const refs = parseContextRefs([{ type: "board_card", board: boardId, card: 1 }]);
    expect(refs).toEqual([{ type: "board_card", board: boardId, card: 1 }]);
    expect(parseContextRefs([{ type: "board_card", board: "nope", card: 1 }])).toBeNull();
    const card = referencedCard(boardId, 1)!;
    const note = boardCardNote(card);
    expect(note).toContain('card c1 on the board "Churn"');
    expect(note).not.toContain("</rye_context>");
    const gone = referencesForModel(refs!, { sops: { get: () => null }, toolGroups: [], boardCard: () => null });
    expect(gone.note).toContain("since been removed");
  });
});
