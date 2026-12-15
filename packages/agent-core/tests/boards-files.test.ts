/**
 * Images and files on a board (2026-12-14): the image and file kinds (made only by the user, described by the
 * attachments store), the attachments' prune keeping every file a card or a history row names, what the agent sees of
 * them, and the web app's pure parts of a drop (files, an address, Rye's own rows, the layout of several).
 */
import { afterEach, describe, expect, test } from "bun:test";
import { mkdtempSync, rmSync } from "node:fs";
import { join } from "node:path";
import { tmpdir } from "node:os";
import { CARD_MIN, IMAGE_CAPTION_H, IMAGE_MAX, LAYOUT_GRID, anyOverlap, boardMarkdown, cardLabel, imageCardSize } from "@rye/shared";
import { AttachmentStore } from "../src/chat/attachments.js";
import { BoardError, BoardsService } from "../src/boards/service.js";
import { boardForTurn, cardLine, referencedCard, setBoardAgentSource } from "../src/boards/agent.js";
import {
  BOARD_REF_MIME,
  DROP_MAX_BYTES,
  canDrop,
  dragRefPayload,
  dropKind,
  dropLayout,
  dropRefusal,
  droppedSize,
  readDraggedRef,
  readDrop,
  singleUrl,
  uriListUrl,
  urlTarget,
} from "../../../apps/web/src/components/board/boardDrop";
import { cardMenuItems, cardText } from "../../../apps/web/src/components/board/boardMenus";

const PNG = new Uint8Array([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a, 0, 0, 0, 13, 1, 2, 3]);
const PDF = new TextEncoder().encode("%PDF-1.4 fake");
const DAY = 24 * 60 * 60 * 1000;

const cleanup: Array<() => void> = [];
afterEach(() => {
  setBoardAgentSource(null);
  for (const fn of cleanup.splice(0)) fn();
});

async function setup() {
  const dir = mkdtempSync(join(tmpdir(), "rye-board-files-"));
  const attachments = new AttachmentStore(join(dir, "attachments"), {
    readPdf: async () => ({ text: "Quarterly report\n\nRevenue grew 12%.", pages: 3 }),
  });
  let clock = 10_000;
  const service = new BoardsService({
    dbPath: join(dir, "board.db"),
    now: () => (clock += 1),
    chats: { create: (id) => `chat-${id}`, setBoard: () => {}, exists: () => true },
    attachment: (id) => {
      const a = attachments.get(id);
      return a ? { name: a.name, mime: a.mime, kind: a.kind, size: a.size, pages: a.pages, text: a.kind === "image" ? null : attachments.text(id) } : null;
    },
  });
  cleanup.push(() => {
    service.close();
    attachments.close();
    rmSync(dir, { recursive: true, force: true });
  });
  const upload = async (name: string, bytes: Uint8Array) => {
    const a = await attachments.add(name, bytes);
    if ("error" in a) throw new Error(a.error);
    return a;
  };
  /** The prune as server.ts runs it, a week later (past the grace day), with no chat referring to anything. */
  const prune = () => attachments.prune(service.referencedAttachmentIds(), DAY, Date.now() + 7 * DAY);
  return { dir, attachments, service, upload, prune };
}

const imageOp = (id: string, extra: Record<string, unknown> = {}) => ({
  op: "add" as const,
  kind: "image" as const,
  title: "",
  at: { x: 100, y: 100 },
  data: { attachment: { id, name: "page says this", mime: "x/forged", kind: "image" as const, size: 1, width: 1600, height: 900, ...extra } },
});

describe("image and file cards", () => {
  test("an image takes its picture's shape, its name and size from the attachments store", async () => {
    const { service, upload } = await setup();
    const board = service.create({ title: "Drops" });
    const png = await upload("chart.png", PNG);
    service.apply(board.id, [imageOp(png.id)], { actor: "user" });
    const card = service.get(board.id).cards[0];
    expect(card.kind).toBe("image");
    expect(card.title).toBe("chart.png");
    expect(card.data.attachment).toMatchObject({ id: png.id, name: "chart.png", mime: "image/png", kind: "image", size: PNG.length, width: 1600, height: 900 });
    expect({ w: card.w, h: card.h }).toEqual(imageCardSize(1600, 900));
    expect(card.pinned).toBe(true);
    expect(cardLabel(card)).toBe("chart.png");
  });

  test("a PDF is a file card with its pages and first lines", async () => {
    const { service, upload } = await setup();
    const board = service.create({ title: "Drops" });
    const pdf = await upload("report.pdf", PDF);
    service.apply(board.id, [{ op: "add", kind: "file", title: "", at: { x: 0, y: 0 }, data: { attachment: { id: pdf.id, name: "x", mime: "", kind: "text", size: 0 } } }], { actor: "user" });
    const card = service.get(board.id).cards[0];
    expect(card.data.attachment).toMatchObject({ kind: "pdf", pages: 3, mime: "application/pdf", preview: "Quarterly report\n\nRevenue grew 12%." });
    expect(boardMarkdown(service.get(board.id))).toContain("file: report.pdf");
    expect(cardText(card)).toContain("Revenue grew 12%.");
  });

  test("refused: an agent adding one, an unknown file, a PDF as an image, a changed file, data on the wrong kind", async () => {
    const { service, upload } = await setup();
    const board = service.create({ title: "Drops" });
    const png = await upload("a.png", PNG);
    const pdf = await upload("b.pdf", PDF);
    const { at: _at, ...unplaced } = imageOp(png.id);
    expect(() => service.apply(board.id, [unplaced], { actor: "rye" })).toThrow(/added by the user/);
    expect(() => service.apply(board.id, [imageOp("att_zzzzzzzzzzzzzzzz")], { actor: "user" })).toThrow(/isn't uploaded/);
    expect(() => service.apply(board.id, [imageOp("not-an-id")], { actor: "user" })).toThrow(BoardError);
    expect(() => service.apply(board.id, [imageOp(pdf.id)], { actor: "user" })).toThrow(/isn't an image/);
    expect(() => service.apply(board.id, [{ op: "add", kind: "image", title: "no file" }], { actor: "user" })).toThrow(/needs data.attachment/);
    expect(() => service.apply(board.id, [{ op: "add", kind: "note", body: "x", data: { attachment: { id: png.id, name: "a", mime: "", kind: "image", size: 1 } } }], { actor: "user" })).toThrow(/image or file card/);
    // Nothing was half-made, and no number was spent.
    expect(service.get(board.id).cards).toEqual([]);
    service.apply(board.id, [imageOp(png.id)], { actor: "user" });
    expect(service.get(board.id).cards[0].number).toBe(1);
    expect(() => service.apply(board.id, [{ op: "update", card: "c1", data: { attachment: { id: pdf.id, name: "b", mime: "", kind: "pdf", size: 1 } } }], { actor: "user" })).toThrow(/can't be changed/);
  });

  test("several dropped at once are one change, said in History as files or images", async () => {
    const { service, upload } = await setup();
    const board = service.create({ title: "Drops" });
    const a = await upload("a.png", PNG);
    const b = await upload("b.png", PNG);
    const spots = dropLayout({ x: 0, y: 0 }, [imageCardSize(1600, 900), imageCardSize(400, 800)]);
    const res = service.apply(board.id, [imageOp(a.id), imageOp(b.id, { width: 400, height: 800 })].map((op, i) => ({ ...op, at: spots[i] })), { actor: "user" });
    expect(res.group).toBeTruthy();
    expect(service.history(board.id)[0].summary).toMatch(/^Added 2 images$/);
    expect(anyOverlap(service.get(board.id).cards)).toBe(false);
  });
});

describe("the attachments' prune keeps what boards hold", () => {
  test("a board-only image survives; a file nothing names goes", async () => {
    const { service, upload, prune, attachments } = await setup();
    const board = service.create({ title: "Drops" });
    const kept = await upload("kept.png", PNG);
    const loose = await upload("loose.png", PNG);
    service.apply(board.id, [imageOp(kept.id)], { actor: "user" });
    expect(prune()).toBe(1);
    expect(attachments.get(kept.id)).not.toBeNull();
    expect(attachments.get(loose.id)).toBeNull();
  });

  test("a removed card's file is kept for undo, and comes back with it", async () => {
    const { service, upload, prune, attachments } = await setup();
    const board = service.create({ title: "Drops" });
    const png = await upload("a.png", PNG);
    service.apply(board.id, [imageOp(png.id)], { actor: "user" });
    service.apply(board.id, [{ op: "remove", card: "c1" }], { actor: "user" });
    expect(service.get(board.id).cards).toEqual([]);
    expect(prune()).toBe(0);
    service.undo(board.id, { actor: "user" });
    expect(service.get(board.id).cards[0].data.attachment?.id).toBe(png.id);
    expect(attachments.get(png.id)).not.toBeNull();
  });

  test("history rows alone keep a file (an undone add can be redone from History)", async () => {
    const { service, upload, prune } = await setup();
    const board = service.create({ title: "Drops" });
    const png = await upload("a.png", PNG);
    service.apply(board.id, [imageOp(png.id)], { actor: "user" });
    service.undo(board.id, { actor: "user" });
    expect(service.referencedAttachmentIds().has(png.id)).toBe(true);
    expect(prune()).toBe(0);
  });

  test("a deleted board keeps its files through its week; once purged they go", async () => {
    const { service, upload, attachments } = await setup();
    const board = service.create({ title: "Drops" });
    const png = await upload("a.png", PNG);
    service.apply(board.id, [imageOp(png.id)], { actor: "user" });
    service.remove(board.id);
    expect(service.referencedAttachmentIds().has(png.id)).toBe(true);
    expect(attachments.prune(service.referencedAttachmentIds(), DAY, Date.now() + 2 * DAY)).toBe(0);
    // Past its week the board is purged (on the next list) and nothing names the file any more.
    const purging = new BoardsService({ dbPath: (service as unknown as { options: { dbPath: string } }).options.dbPath, now: () => Date.now() + 30 * DAY, chats: { create: () => null, setBoard: () => {}, exists: () => false } });
    cleanup.push(() => purging.close());
    purging.list();
    expect(purging.referencedAttachmentIds().size).toBe(0);
  });

  test("no boards: nothing is created and nothing is held", async () => {
    const { service } = await setup();
    expect(service.referencedAttachmentIds().size).toBe(0);
    expect(service.list()).toEqual([]);
  });
});

describe("what the agent sees", () => {
  test("one line each: the kind, the name, an image's description, the id read_attachment_tool takes; the tool's group comes with the board", async () => {
    const { service, upload } = await setup();
    const board = service.create({ title: "Drops" });
    const png = await upload("chart.png", PNG);
    const pdf = await upload("report.pdf", PDF);
    service.apply(board.id, [imageOp(png.id), { op: "add", kind: "file", title: "", at: { x: 600, y: 0 }, data: { attachment: { id: pdf.id, name: "r", mime: "", kind: "pdf", size: 1 } } }], { actor: "user" });
    setBoardAgentSource({ service, chatOfSession: (s) => (s === "s-board" ? board.chatId! : null), describe: (id) => (id === png.id ? "A bar chart of revenue by region." : null) });
    const detail = service.get(board.id);
    const [img, file] = detail.cards;
    const line = (c: typeof img) => cardLine(c, detail.cards, detail.links);
    expect(line(img)).toContain('c1 image "chart.png"');
    expect(line(img)).toContain("A bar chart of revenue by region.");
    expect(line(img)).toContain(`read_attachment_tool id ${png.id}`);
    expect(line(file)).toContain("PDF, 3 pages");
    expect(line(file)).not.toContain("Revenue grew");
    const turn = boardForTurn({ sessionId: "s-board", lean: false, authoring: false, history: [], refs: [] })!;
    expect(turn.groups).toEqual(["board", "attachments"]);
    expect(turn.note).toContain(png.id);
    // A card selected into the composer says the same.
    expect(referencedCard(board.id, 2)?.body).toContain(`read_attachment_tool id ${pdf.id}`);
  });

  test("a board without files loads only its own group", async () => {
    const { service } = await setup();
    const board = service.create({ title: "Plain" });
    service.apply(board.id, [{ op: "add", kind: "note", body: "hi" }], { actor: "user" });
    setBoardAgentSource({ service, chatOfSession: () => board.chatId! });
    expect(boardForTurn({ sessionId: "s", lean: false, authoring: false, history: [], refs: [] })!.groups).toEqual(["board"]);
  });
});

describe("an image card's size", () => {
  test("the picture scaled down to fit, never up, with its caption; unknown pixels take the kind's size", () => {
    expect(imageCardSize(1600, 900)).toEqual({ w: IMAGE_MAX.w, h: Math.round(900 * (IMAGE_MAX.w / 1600)) + IMAGE_CAPTION_H });
    expect(imageCardSize(400, 1600)).toEqual({ w: CARD_MIN.w, h: IMAGE_MAX.h + IMAGE_CAPTION_H });
    expect(imageCardSize(200, 150)).toEqual({ w: 200, h: 150 + IMAGE_CAPTION_H });
    expect(imageCardSize(10, 10).w).toBe(CARD_MIN.w);
    expect(imageCardSize()).toEqual({ w: 320, h: 240 });
    expect(imageCardSize(0, 100)).toEqual({ w: 320, h: 240 });
  });
});

describe("reading a drop", () => {
  const data = (entries: Record<string, string>, files: unknown[] = []) => ({ types: [...Object.keys(entries), ...(files.length ? ["Files"] : [])], getData: (t: string) => entries[t] ?? "", files });

  test("files", () => {
    const f = { name: "a.png", type: "image/png", size: 3 };
    expect(readDrop(data({}, [f]))).toEqual({ kind: "files", files: [f] });
    expect(canDrop(["Files"])).toBe(true);
  });

  test("an address: a uri-list (comments skipped) or plain text that is one address", () => {
    expect(readDrop(data({ "text/uri-list": "# from a browser\nhttps://www.example.com/docs/a%20b/\n" }))).toEqual({ kind: "url", target: { type: "url", ref: "https://www.example.com/docs/a%20b/", label: "example.com/docs/a b" } });
    expect(readDrop(data({ "text/plain": "  https://example.com  " }))).toMatchObject({ kind: "url", target: { ref: "https://example.com/", label: "example.com" } });
    expect(readDrop(data({ "text/plain": "see https://example.com" }))).toBeNull();
    expect(readDrop(data({ "text/plain": "javascript:alert(1)" }))).toBeNull();
    expect(singleUrl("ftp://example.com")).toBeNull();
    expect(uriListUrl("#only a comment")).toBeNull();
    expect(urlTarget(`https://example.com/${"a".repeat(200)}`).label!.length).toBe(120);
  });

  test("Rye's own rows, before anything else they carry", () => {
    const chat = data({ [BOARD_REF_MIME]: dragRefPayload({ type: "chat", ref: "c-1", label: "Churn" }), "text/plain": "https://example.com" });
    expect(readDrop(chat)).toEqual({ kind: "ref", target: { type: "chat", ref: "c-1", label: "Churn" } });
    expect(readDrop(data({ [BOARD_REF_MIME]: dragRefPayload({ type: "note", ref: "ops/plan.md", label: "plan" }) }))).toEqual({ kind: "ref", target: { type: "note", ref: "ops/plan.md", label: "plan" } });
    expect(readDraggedRef(JSON.stringify({ type: "task", ref: "12" }))).toEqual({ type: "task", ref: "12" });
    expect(readDraggedRef(JSON.stringify({ type: "task", ref: "T-12" }))).toBeNull();
    expect(readDraggedRef(JSON.stringify({ type: "board", ref: "b1" }))).toBeNull();
    expect(readDraggedRef("not json")).toBeNull();
    expect(canDrop([BOARD_REF_MIME])).toBe(true);
    expect(canDrop(["application/x-rye-chat"])).toBe(false);
  });

  test("what a file will be, and what is refused before uploading", () => {
    expect(dropKind({ name: "a.PNG", type: "" })).toBe("image");
    expect(dropKind({ name: "a.svg", type: "image/svg+xml" })).toBe("file");
    expect(dropKind({ name: "r.pdf", type: "application/pdf" })).toBe("file");
    expect(dropRefusal({ name: "big.pdf", size: DROP_MAX_BYTES + 1 })).toMatch(/too large/);
    expect(dropRefusal({ name: "e.txt", size: 0 })).toMatch(/empty/);
    expect(dropRefusal({ name: "ok.txt", size: 10 })).toBeNull();
  });
});

describe("laying out several dropped items", () => {
  test("the first at the drop point, the rest in rows a grid step apart, on the grid, never overlapping", () => {
    const sizes = [droppedSize("image", { width: 1600, height: 900 }), droppedSize("file"), droppedSize("image", { width: 300, height: 700 }), droppedSize("link"), droppedSize("image")];
    const spots = dropLayout({ x: 103, y: 47 }, sizes);
    expect(spots[0]).toEqual({ x: 100, y: 40 });
    for (const s of spots) expect([s.x % LAYOUT_GRID, s.y % LAYOUT_GRID]).toEqual([0, 0]);
    const rects = spots.map((s, i) => ({ id: i, ...s, w: sizes[i].w, h: sizes[i].h }));
    expect(anyOverlap(rects)).toBe(false);
    // Three columns for five: two rows.
    expect(new Set(spots.map((s) => s.y)).size).toBe(2);
    expect(dropLayout({ x: 0, y: 0 }, [droppedSize("link")])).toEqual([{ x: 0, y: 0 }]);
  });
});

describe("the card menu", () => {
  test("an image opens in the viewer and a file in a new tab, in place of Edit", () => {
    const base = { id: 1, number: 1, title: "a", body: "", status: null, pinned: true, color: "", createdBy: "user", source: {}, x: 0, y: 0, w: 1, h: 1, rev: 1, updatedAt: 1, createdAt: 1 };
    const attachment = { id: "att_aaaaaaaaaaaaaaaa", name: "a", mime: "", kind: "image" as const, size: 1 };
    const image = cardMenuItems({ ...base, kind: "image", data: { attachment } } as never, false);
    const file = cardMenuItems({ ...base, kind: "file", data: { attachment: { ...attachment, kind: "pdf" } } } as never, false);
    expect(image[0]).toBe("view");
    expect(file[0]).toBe("open");
    expect(image).not.toContain("edit");
    expect(file).not.toContain("edit");
  });
});
