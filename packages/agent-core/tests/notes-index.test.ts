import { describe, expect, test } from "bun:test";
import { existsSync, rmSync } from "node:fs";
import { linkCatalog, notePathForLink, parseWikiLink, plainInline, resolveNoteLink } from "@rye/shared";
import { NotesIndex } from "../src/notes/index-db.js";
import { parseNote, plainLine } from "../src/notes/parse.js";
import { NotesVault } from "../src/notes/vault.js";
import { vault, type TempVault } from "./notes-test-utils.js";

describe("link resolution, as Obsidian does it", () => {
  const catalog = linkCatalog(
    [
      { path: "Returns.md", aliases: ["RMA", "Sending things back"] },
      { path: "Ideas/Returns.md" },
      { path: "Ideas/Pricing.md", aliases: ["Price list"] },
      { path: "Work/Projects/Roadmap.md" },
      { path: "Work/Roadmap.md" },
      { path: "Archive/2025/Projects/Roadmap.md" },
      { path: "Daily/2026-12-08.md" },
      { path: "Work/Plan v2.md" },
    ],
    ["attachments/deep/diagram.png", "Work/diagram.png", "files/report.pdf"],
  );
  const from = (source: string) => (target: string) => resolveNoteLink(catalog, target, source);

  test("a name finds the note wherever it is, whatever the capitals", () => {
    const link = from("Daily/2026-12-08.md");
    expect(link("Pricing")).toBe("Ideas/Pricing.md");
    expect(link("pricing")).toBe("Ideas/Pricing.md");
    expect(link("Pricing.md")).toBe("Ideas/Pricing.md");
    expect(link("Plan v2")).toBe("Work/Plan v2.md");
    expect(link("2026-12-08")).toBe("Daily/2026-12-08.md");
    expect(link("Nowhere")).toBeNull();
  });

  test("several notes with one name: the one beside the linking note, else the shortest path", () => {
    // A bare name is also a path from the root, which is how Obsidian writes a link to the root's note.
    expect(from("Daily/2026-12-08.md")("Returns")).toBe("Returns.md");
    expect(from("Ideas/Pricing.md")("Returns")).toBe("Returns.md");
    expect(from("Ideas/Pricing.md")("Ideas/Returns")).toBe("Ideas/Returns.md");
    expect(from("Daily/2026-12-08.md")("Roadmap")).toBe("Work/Roadmap.md");
    expect(from("Work/Projects/Roadmap.md")("Roadmap")).toBe("Work/Projects/Roadmap.md");
    expect(from("Archive/2025/Projects/Roadmap.md")("Roadmap")).toBe("Archive/2025/Projects/Roadmap.md");
  });

  test("a path is taken from the vault's root, then from the note's folder, then as the end of a path", () => {
    const link = from("Work/Roadmap.md");
    expect(link("Ideas/Returns")).toBe("Ideas/Returns.md");
    expect(link("/Returns")).toBe("Returns.md");
    expect(link("Projects/Roadmap")).toBe("Work/Projects/Roadmap.md");
    expect(from("Daily/2026-12-08.md")("Projects/Roadmap")).toBe("Work/Projects/Roadmap.md");
    expect(from("Daily/2026-12-08.md")("2025/Projects/Roadmap")).toBe("Archive/2025/Projects/Roadmap.md");
    expect(link("../Ideas/Pricing")).toBe("Ideas/Pricing.md");
    expect(link("../../../etc/passwd")).toBeNull();
    expect(link("Missing/Returns")).toBeNull();
  });

  test("aliases resolve, after names", () => {
    const link = from("Daily/2026-12-08.md");
    expect(link("RMA")).toBe("Returns.md");
    expect(link("price list")).toBe("Ideas/Pricing.md");
    expect(link("Sending things back")).toBe("Returns.md");
    // A note really called that wins over an alias.
    const both = linkCatalog([{ path: "A.md", aliases: ["B"] }, { path: "B.md" }]);
    expect(resolveNoteLink(both, "B", "A.md")).toBe("B.md");
  });

  test("attachments resolve by file name, and a link with nothing named is the note itself", () => {
    const link = from("Work/Roadmap.md");
    expect(link("diagram.png")).toBe("Work/diagram.png");
    expect(from("Daily/2026-12-08.md")("diagram.png")).toBe("Work/diagram.png");
    expect(from("attachments/deep/Notes.md")("diagram.png")).toBe("attachments/deep/diagram.png");
    expect(link("report.pdf")).toBe("files/report.pdf");
    expect(link("files/report.pdf")).toBe("files/report.pdf");
    expect(link("")).toBe("Work/Roadmap.md");
  });

  test("the parts of a wikilink", () => {
    expect(parseWikiLink("Returns")).toEqual({ target: "Returns" });
    expect(parseWikiLink("Returns#Policy")).toEqual({ target: "Returns", heading: "Policy" });
    expect(parseWikiLink("Ideas/Returns#Policy|the policy")).toEqual({ target: "Ideas/Returns", heading: "Policy", display: "the policy" });
    expect(parseWikiLink("#Policy")).toEqual({ target: "", heading: "Policy" });
    expect(parseWikiLink(" Returns | shown ")).toEqual({ target: "Returns", display: "shown" });
  });

  test("the note an unresolved link creates", () => {
    expect(notePathForLink("New idea")).toBe("New idea.md");
    expect(notePathForLink("Ideas/New idea")).toBe("Ideas/New idea.md");
    expect(notePathForLink("Already.md")).toBe("Already.md");
    for (const bad of ["", "../up", ".hidden", "a/.b/c", "what?", "a:b", "image.png", "a /b"]) expect(notePathForLink(bad)).toBeNull();
  });
});

describe("reading a note", () => {
  const note = parseNote(
    "Ideas/Returns.md",
    [
      "---",
      "title: Returns policy",
      "aliases: [RMA, Refund rules]",
      "tags: [policy, ops/returns]",
      "created_by: rye",
      "---",
      "# Returns",
      "",
      "See [[Pricing]] and [[Work/Roadmap#Q1|the roadmap]], or ![[diagram.png]]. #draft #2026 #ops/returns",
      "",
      "## Policy ##",
      "A [doc](../Work/Plan%20v2.md#Scope), [the web](https://example.com/#frag) and `[[not a link]] #nottag`.",
      "",
      "```md",
      "[[inside code]] #codetag",
      "# not a heading",
      "```",
      "Email a#b, C# and issue#12 aren't tags; #Übung and #a_b-c are.",
    ].join("\n"),
  );

  test("title, aliases and front matter", () => {
    expect(note.title).toBe("Returns policy");
    expect(note.aliases).toEqual(["RMA", "Refund rules"]);
    expect(note.createdBy).toBe("rye");
    expect(note.frontmatter?.tags).toEqual(["policy", "ops/returns"]);
    expect(note.body.startsWith("# Returns")).toBe(true);
  });

  test("headings, with their lines", () => {
    expect(note.headings).toEqual([
      { level: 1, text: "Returns", line: 7 },
      { level: 2, text: "Policy", line: 11 },
    ]);
  });

  test("links of each kind, none from code", () => {
    expect(note.links.map((l) => [l.kind, l.target, l.heading ?? null, l.line])).toEqual([
      ["wikilink", "Pricing", null, 9],
      ["wikilink", "Work/Roadmap", "Q1", 9],
      ["embed", "diagram.png", null, 9],
      ["markdown", "../Work/Plan v2.md", "Scope", 12],
    ]);
    expect(note.links[1].raw).toBe("Work/Roadmap#Q1|the roadmap");
  });

  test("tags from the text and from front matter, once each", () => {
    expect(note.tags.sort()).toEqual(["a_b-c", "draft", "ops/returns", "policy", "Übung"].sort());
  });

  test("a line as it reads, for search hits and backlinks", () => {
    expect(plainLine("  - [ ] Unless it was a **gift** card, see [[Pricing#Gift cards|the rules]]")).toBe("Unless it was a gift card, see the rules");
    expect(plainLine("## Gift cards")).toBe("Gift cards");
    expect(plainLine("> 2. *Quoted* and ~~gone~~ ==lit== `code` [site](https://a.b) ![[img.png]] #tag")).toBe("Quoted and gone lit code site img.png #tag");
    expect(plainLine("snake_case_name and 2 * 3 * 4 stay")).toBe("snake_case_name and 2 * 3 * 4 stay");
    // A heading's text in the outline: its marks go, but a number or dash it starts with is part of it.
    expect(plainInline("**Plan** for _Q1_ with [[Pricing|prices]]")).toBe("Plan for Q1 with prices");
    expect(plainInline("1. Introduction")).toBe("1. Introduction");
    expect(plainInline("- not a list")).toBe("- not a list");
  });

  test("a title falls back to the first heading, then the file name", () => {
    expect(parseNote("a/Plain.md", "## Sub first\ntext").title).toBe("Sub first");
    expect(parseNote("a/Plain.md", "just text").title).toBe("Plain");
    expect(parseNote("a/Plain.md", "---\nnot: [closed\n---\ntext").frontmatter).toBeNull();
    expect(parseNote("a/Plain.md", "---\nnever closed\ntext").body).toBe("---\nnever closed\ntext");
  });
});

function seed(v: TempVault): void {
  v.write("Returns.md", "---\naliases: [RMA]\ntags: [policy]\n---\n# Returns\n\nSee [[Pricing]] and [[Missing note]]. #ops\n");
  v.write("Ideas/Pricing.md", "# Pricing\n\nBack to [[Returns]], and again [[returns#Policy|the policy]].\n\nAn RMA costs us twice. #ops #money\n");
  v.write("Ideas/Roadmap.md", "# Roadmap\n\nPricing changes land in Q1. The returns flow is next.\n\n![[diagram.png]] and [the plan](Pricing.md)\n");
  v.write("Daily/2026-12-08.md", "Talked about [[RMA]] handling.\n");
  v.write("attachments/diagram.png", new Uint8Array([137, 80, 78, 71]));
}

describe("the index", () => {
  test("the tree: titles, tag counts, folders and attachments", vault((v) => {
    seed(v);
    const tree = v.service().tree();
    expect(tree.vault).toEqual({ dir: v.dir, exists: true, obsidian: false });
    expect(tree.notes.map((n) => [n.path, n.title, n.tags])).toEqual([
      ["Daily/2026-12-08.md", "2026-12-08", 0],
      ["Ideas/Pricing.md", "Pricing", 2],
      ["Ideas/Roadmap.md", "Roadmap", 0],
      ["Returns.md", "Returns", 2],
    ]);
    expect(tree.notes.find((n) => n.path === "Returns.md")?.aliases).toEqual(["RMA"]);
    expect(tree.folders).toEqual(["attachments", "Daily", "Ideas"]);
    expect(tree.attachments.map((a) => a.path)).toEqual(["attachments/diagram.png"]);
    expect(tree.tags).toEqual([{ tag: "ops", count: 2 }, { tag: "money", count: 1 }, { tag: "policy", count: 1 }]);
  }));

  test("backlinks, outgoing links and unlinked mentions", vault((v) => {
    seed(v);
    const service = v.service();
    const returns = service.links("Returns.md");
    expect(returns.outgoing.map((l) => [l.target, l.resolved])).toEqual([["Pricing", "Ideas/Pricing.md"], ["Missing note", null]]);
    expect(returns.backlinks.map((l) => [l.path, l.line])).toEqual([
      ["Daily/2026-12-08.md", 1],
      // Two links on that line, one mention.
      ["Ideas/Pricing.md", 3],
    ]);
    // The line as it reads, not as it is written.
    expect(returns.backlinks[0].text).toBe("Talked about RMA handling.");
    expect(returns.backlinks[1].text).toBe("Back to Returns, and again the policy.");
    // Roadmap says "returns" without linking; Pricing says "RMA" but already links, so it isn't listed again.
    expect(returns.unlinked.map((m) => [m.path, m.line])).toEqual([["Ideas/Roadmap.md", 3]]);

    const pricing = service.links("Ideas/Pricing.md");
    expect(pricing.backlinks.map((l) => l.path)).toEqual(["Ideas/Roadmap.md", "Returns.md"]);
    expect(service.links("Ideas/Roadmap.md").outgoing.map((l) => [l.kind, l.resolved])).toEqual([
      ["embed", "attachments/diagram.png"],
      ["markdown", "Ideas/Pricing.md"],
    ]);
  }));

  test("a link resolves once its note exists, and stops when it is gone", vault((v) => {
    seed(v);
    const service = v.service();
    const missing = () => service.links("Returns.md").outgoing.find((l) => l.target === "Missing note")?.resolved;
    expect(missing()).toBeNull();
    service.create("Ideas/Missing note.md", "now here\n");
    expect(missing()).toBe("Ideas/Missing note.md");
    expect(service.links("Ideas/Missing note.md").backlinks.map((l) => l.path)).toEqual(["Returns.md"]);
    service.remove("Ideas/Missing note.md");
    expect(missing()).toBeNull();
    // A rename done through Rye keeps the note's backlinks pointing at it only while the name still matches.
    service.move("Ideas/Pricing.md", "Ideas/Prices.md");
    expect(service.links("Returns.md").outgoing[0].resolved).toBeNull();
    expect(service.tree().notes.map((n) => n.path)).toContain("Ideas/Prices.md");
  }));

  test("dot folders, node_modules and .gitignore'd files are not notes", vault((v) => {
    seed(v);
    v.write(".obsidian/app.json", "{}");
    v.write(".obsidian/plugins/x/README.md", "# plugin");
    v.write(".git/description.md", "git");
    v.write(".trash/Old.md", "# Old");
    v.write("node_modules/pkg/README.md", "# pkg");
    v.write(".gitignore", "private/\n*.draft.md\n");
    v.write("private/Diary.md", "secret [[Returns]]");
    v.write("Ideas/Half.draft.md", "half [[Returns]]");
    const service = v.service();
    const tree = service.tree();
    expect(tree.vault.obsidian).toBe(true);
    expect(tree.notes.map((n) => n.path)).toEqual(["Daily/2026-12-08.md", "Ideas/Pricing.md", "Ideas/Roadmap.md", "Returns.md"]);
    expect(tree.folders).toEqual(["attachments", "Daily", "Ideas"]);
    expect(service.search("secret")).toEqual([]);
    expect(service.search("plugin")).toEqual([]);
    expect(service.links("Returns.md").backlinks.map((l) => l.path)).not.toContain("private/Diary.md");
  }));

  test("search: by words, by the start of a word, by name and alias, with the line", vault((v) => {
    seed(v);
    const service = v.service();
    const paths = (q: string) => service.search(q).map((hit) => hit.path);
    expect(paths("pricing")[0]).toBe("Ideas/Pricing.md");
    expect(paths("pric")).toContain("Ideas/Pricing.md");
    expect(paths("rma")[0]).toBe("Returns.md");
    expect(paths("road")).toEqual(["Ideas/Roadmap.md"]);
    expect(paths("2026-12")).toEqual(["Daily/2026-12-08.md"]);
    expect(paths("costs twice")).toEqual(["Ideas/Pricing.md"]);
    expect(paths("zebra")).toEqual([]);
    expect(paths("")).toEqual([]);
    expect(paths('"; DROP TABLE notes; --')).toEqual([]);
    // Another form of the word still finds it (word roots), and part of a name does too.
    expect(paths("landing")).toEqual(["Ideas/Roadmap.md"]);
    expect(paths("eturn")).toContain("Returns.md");

    const hit = service.search("costs")[0];
    expect(hit.titleMatch).toBe(false);
    expect(hit.excerpts).toEqual([{ line: 5, text: "An RMA costs us twice. #ops #money" }]);
    expect(service.search("returns").find((h) => h.path === "Returns.md")?.titleMatch).toBe(true);
    // Lines are counted in the file, front matter included.
    expect(service.search("pricing").find((h) => h.path === "Returns.md")?.excerpts[0].line).toBe(7);
  }));

  test("it is rebuilt from the files when missing, and when its version changes", vault((v) => {
    seed(v);
    const first = v.service();
    const before = first.tree();
    const links = first.links("Returns.md");
    first.close();

    rmSync(v.dbPath);
    rmSync(`${v.dbPath}-wal`, { force: true });
    rmSync(`${v.dbPath}-shm`, { force: true });
    const second = v.service();
    expect(second.tree()).toEqual(before);
    expect(second.links("Returns.md")).toEqual(links);
    second.close();

    // The same check NotesIndex makes on opening: rows from another version, or another folder, are dropped.
    const index = new NotesIndex(new NotesVault(v.dir), v.dbPath);
    expect(index.notes().length).toBe(4);
    expect(index.rebuild().map((e) => e.type)).toEqual(["added", "added", "added", "added"]);
    expect(index.notes().length).toBe(4);
    index.close();
    const elsewhere = new NotesIndex(new NotesVault(`${v.dir}-other`), v.dbPath);
    expect(elsewhere.notes()).toEqual([]);
    elsewhere.close();
  }));

  test("nothing is created until the vault exists", vault((v) => {
    const service = v.service();
    expect(service.tree()).toEqual({ vault: { dir: v.dir, exists: false, obsidian: false }, notes: [], folders: [], attachments: [], tags: [] });
    expect(service.search("anything")).toEqual([]);
    const off = service.subscribe(() => {});
    off();
    expect(existsSync(v.dir)).toBe(false);
    expect(existsSync(v.dbPath)).toBe(false);

    service.create("First.md", "# First\n");
    expect(existsSync(v.dbPath)).toBe(true);
    expect(service.tree().notes.map((n) => n.path)).toEqual(["First.md"]);
  }));
});
