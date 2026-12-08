import { describe, expect, test } from "bun:test";
import { existsSync, readFileSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import type { NoteConflict, NoteFile, NoteLinks, NoteSearchHit, NotesTree } from "@rye/shared";
import { notesRoutes } from "../src/notes/routes.js";
import { hashBytes } from "../src/notes/vault.js";
import { vault, type TempVault } from "./notes-test-utils.js";

const JSON_HEADERS = { "Content-Type": "application/json" };

function routes(v: TempVault) {
  const service = v.service();
  const app = notesRoutes(() => service);
  const call = (method: string, path: string, body?: unknown, headers: Record<string, string> = JSON_HEADERS) =>
    app.request(`http://local${path}`, { method, headers, ...(body === undefined ? {} : { body: typeof body === "string" ? body : JSON.stringify(body) }) });
  return {
    service,
    get: (path: string) => app.request(`http://local${path}`),
    put: (path: string, body: unknown) => call("PUT", path, body),
    post: (path: string, body: unknown) => call("POST", path, body),
    del: (path: string) => call("DELETE", path),
    call,
  };
}

describe("/notes/ routes", () => {
  test("an unused vault answers empty and creates nothing", vault(async (v) => {
    const r = routes(v);
    const tree = (await (await r.get("/tree")).json()) as NotesTree;
    expect(tree).toEqual({ vault: { dir: v.dir, exists: false, obsidian: false }, notes: [], folders: [], attachments: [], tags: [] });
    expect(await (await r.get("/search?q=anything")).json()).toEqual({ hits: [] });
    expect((await r.get("/file?path=Nope.md")).status).toBe(404);
    expect((await r.get("/links?path=Nope.md")).status).toBe(404);
    expect(existsSync(v.dir)).toBe(false);
    expect(existsSync(v.dbPath)).toBe(false);
  }));

  test("create, read, save, and a 409 with the current version for a stale base", vault(async (v) => {
    const r = routes(v);
    const created = await r.post("/file", { path: "Ideas/Returns.md", content: "---\ntitle: Returns policy\n---\n# Returns\n\n## Policy\n" });
    expect(created.status).toBe(200);
    const file = (await created.json()) as NoteFile;
    expect(file).toMatchObject({ path: "Ideas/Returns.md", title: "Returns policy", hash: hashBytes("---\ntitle: Returns policy\n---\n# Returns\n\n## Policy\n"), frontmatter: { title: "Returns policy" } });
    expect(file.outline).toEqual([{ level: 1, text: "Returns", line: 4 }, { level: 2, text: "Policy", line: 6 }]);

    expect((await r.post("/file", { path: "Ideas/Returns.md", content: "again" })).status).toBe(409);
    expect(((await (await r.get("/file?path=Ideas%2FReturns.md")).json()) as NoteFile).content).toBe(file.content);
    expect(await (await r.get("/outline?path=Ideas/Returns.md")).json()).toEqual({ outline: file.outline });

    const saved = await r.put("/file", { path: "Ideas/Returns.md", content: "# Returns\n\nEdited.\n", baseHash: file.hash });
    expect(saved.status).toBe(200);
    const after = (await saved.json()) as NoteFile;
    expect(after.title).toBe("Returns");
    expect(readFileSync(join(v.dir, "Ideas/Returns.md"), "utf8")).toBe("# Returns\n\nEdited.\n");

    const stale = await r.put("/file", { path: "Ideas/Returns.md", content: "from an old tab\n", baseHash: file.hash });
    expect(stale.status).toBe(409);
    expect((await stale.json()) as NoteConflict).toEqual({ error: "This note changed on disk since it was opened.", code: "conflict", content: "# Returns\n\nEdited.\n", hash: after.hash });
    expect(readFileSync(join(v.dir, "Ideas/Returns.md"), "utf8")).toBe("# Returns\n\nEdited.\n");

    // An edit made outside Rye is caught the same way.
    writeFileSync(join(v.dir, "Ideas/Returns.md"), "# Returns\n\nEdited in Obsidian.\n");
    const outside = await r.put("/file", { path: "Ideas/Returns.md", content: "mine\n", baseHash: after.hash });
    expect(outside.status).toBe(409);
    expect(((await outside.json()) as NoteConflict).content).toBe("# Returns\n\nEdited in Obsidian.\n");
  }));

  test("a new note may start empty, and bad bodies are refused", vault(async (v) => {
    const r = routes(v);
    expect(((await (await r.post("/file", { path: "Untitled.md" })).json()) as NoteFile).content).toBe("");
    expect((await r.post("/file", { path: "x.md", content: 12 })).status).toBe(400);
    expect((await r.post("/file", { content: "no path" })).status).toBe(400);
    expect((await r.post("/file", { path: "../escape.md", content: "x" })).status).toBe(400);
    expect((await r.post("/file", { path: "notes.txt", content: "x" })).status).toBe(400);
    expect((await r.put("/file", { path: "Untitled.md", content: "x" })).status).toBe(400);
    expect((await r.put("/file", { path: "Missing.md", content: "x", baseHash: "abc" })).status).toBe(404);
    expect((await r.post("/file", "[1,2]")).status).toBe(400);
    expect((await r.get("/file")).status).toBe(400);
    expect((await r.get("/file?path=.obsidian/app.json")).status).toBe(400);
    expect((await r.get("/nothing")).status).toBe(404);
  }));

  test("every write takes JSON from a local origin only", vault(async (v) => {
    const r = routes(v);
    await r.post("/file", { path: "Note.md", content: "x" });
    const body = JSON.stringify({ path: "Other.md", content: "x" });
    // What a form on another site can send without a preflight.
    for (const type of ["text/plain", "application/x-www-form-urlencoded", "multipart/form-data"]) {
      expect((await r.call("POST", "/file", body, { "Content-Type": type })).status).toBe(415);
      expect((await r.call("PUT", "/file", body, { "Content-Type": type })).status).toBe(415);
      expect((await r.call("POST", "/move", body, { "Content-Type": type })).status).toBe(415);
      expect((await r.call("POST", "/folder", body, { "Content-Type": type })).status).toBe(415);
    }
    expect((await r.call("DELETE", "/file?path=Note.md", undefined, {})).status).toBe(415);
    expect((await r.call("POST", "/file", body, { ...JSON_HEADERS, Origin: "https://evil.example" })).status).toBe(403);
    expect((await r.call("DELETE", "/file?path=Note.md", undefined, { ...JSON_HEADERS, Origin: "https://evil.example" })).status).toBe(403);
    expect(existsSync(join(v.dir, "Other.md"))).toBe(false);
    expect(existsSync(join(v.dir, "Note.md"))).toBe(true);
    expect((await r.call("POST", "/file", body, { ...JSON_HEADERS, Origin: "http://localhost:8080" })).status).toBe(200);
    expect((await r.call("POST", "/folder", JSON.stringify({ path: "Inbox" }), { ...JSON_HEADERS, Origin: "http://127.0.0.1:8080" })).status).toBe(200);
  }));

  test("move, folder, delete to .trash, and the tree after each", vault(async (v) => {
    const r = routes(v);
    await r.post("/file", { path: "Draft.md", content: "# Draft\n" });
    expect(await (await r.post("/folder", { path: "Archive/2026" })).json()).toEqual({ path: "Archive/2026" });
    expect((await r.post("/folder", { path: "Archive/2026" })).status).toBe(409);
    expect(await (await r.post("/move", { from: "Draft.md", to: "Archive/2026/Final.md" })).json()).toEqual({ from: "Draft.md", to: "Archive/2026/Final.md" });
    expect((await r.post("/move", { from: "Draft.md", to: "Elsewhere.md" })).status).toBe(404);
    let tree = (await (await r.get("/tree")).json()) as NotesTree;
    expect(tree.notes.map((n) => n.path)).toEqual(["Archive/2026/Final.md"]);
    expect(tree.folders).toEqual(["Archive", "Archive/2026"]);

    expect(await (await r.del("/file?path=Archive/2026/Final.md")).json()).toEqual({ path: "Archive/2026/Final.md", trashed: ".trash/Final.md" });
    expect(readFileSync(join(v.dir, ".trash/Final.md"), "utf8")).toBe("# Draft\n");
    tree = (await (await r.get("/tree")).json()) as NotesTree;
    expect(tree.notes).toEqual([]);
    expect((await r.del("/file?path=Archive/2026/Final.md")).status).toBe(404);
  }));

  test("search and links", vault(async (v) => {
    const r = routes(v);
    await r.post("/file", { path: "Returns.md", content: "# Returns\n\nSee [[Pricing]].\n" });
    await r.post("/file", { path: "Pricing.md", content: "# Pricing\n\nRefunds cost money.\n" });
    const { hits } = (await (await r.get("/search?q=refund&limit=5")).json()) as { hits: NoteSearchHit[] };
    expect(hits).toEqual([{ path: "Pricing.md", title: "Pricing", titleMatch: false, excerpts: [{ line: 3, text: "Refunds cost money." }] }]);
    const links = (await (await r.get("/links?path=Pricing.md")).json()) as NoteLinks;
    expect(links.backlinks).toEqual([{ path: "Returns.md", title: "Returns", line: 3, text: "See Pricing." }]);
    expect(((await (await r.get("/links?path=Returns.md")).json()) as NoteLinks).outgoing).toEqual([{ target: "Pricing", resolved: "Pricing.md", line: 3, kind: "wikilink" }]);
  }));

  test("attachments are served so they can't run as a page; notes and hidden files aren't served", vault(async (v) => {
    const r = routes(v);
    v.write("attachments/logo.svg", "<svg xmlns='http://www.w3.org/2000/svg'><script>alert(1)</script></svg>");
    v.write("attachments/page.html", "<script>alert(1)</script>");
    v.write("files/report.pdf", "%PDF-1.4");
    v.write("Note.md", "# Note");
    v.write(".obsidian/app.json", "{}");

    const svg = await r.get("/attachment?path=attachments/logo.svg");
    expect(svg.status).toBe(200);
    expect(svg.headers.get("content-type")).toBe("image/svg+xml");
    expect(svg.headers.get("content-security-policy")).toContain("sandbox");
    expect(svg.headers.get("x-content-type-options")).toBe("nosniff");

    const html = await r.get("/attachment?path=attachments/page.html");
    expect(html.headers.get("content-type")).toBe("application/octet-stream");
    expect(html.headers.get("content-disposition")).toStartWith("attachment");

    const pdf = await r.get("/attachment?path=files/report.pdf");
    expect(pdf.headers.get("content-type")).toBe("application/pdf");
    expect(pdf.headers.get("content-security-policy")).toBeNull();

    expect((await r.get("/attachment?path=Note.md")).status).toBe(400);
    expect((await r.get("/attachment?path=.obsidian/app.json")).status).toBe(400);
    expect((await r.get("/attachment?path=../outside.png")).status).toBe(400);
    expect((await r.get("/attachment?path=missing.png")).status).toBe(404);
  }));

  test("events: a change is sent to a listening tab as it happens", vault(async (v) => {
    const r = routes(v);
    await r.post("/file", { path: "Note.md", content: "one\n" });
    const res = await r.get("/events");
    expect(res.headers.get("content-type")).toBe("text/event-stream");
    const reader = res.body!.getReader();
    const decoder = new TextDecoder();
    let seen = "";
    const readUntil = async (text: string) => {
      const deadline = Date.now() + 3000;
      while (!seen.includes(text)) {
        if (Date.now() > deadline) throw new Error(`no "${text}" in: ${seen}`);
        const { value, done } = await reader.read();
        if (done) break;
        seen += decoder.decode(value, { stream: true });
      }
    };
    await readUntil(": listening");
    await r.put("/file", { path: "Note.md", content: "two\n", baseHash: hashBytes("one\n") });
    await readUntil(`data: ${JSON.stringify({ type: "changed", path: "Note.md", hash: hashBytes("two\n") })}\n\n`);
    writeFileSync(join(v.dir, "Outside.md"), "dropped in\n");
    r.service.sync();
    await readUntil(`"type":"added","path":"Outside.md"`);
    await reader.cancel();
  }));
});
