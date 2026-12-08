import { describe, expect, test } from "bun:test";
import { chmodSync, existsSync, mkdirSync, readdirSync, readFileSync, statSync, symlinkSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { cleanNotePath, gitignoreMatcher, hashBytes, NoteError, NotesVault } from "../src/notes/vault.js";
import { vault } from "./notes-test-utils.js";

function refusal(fn: () => unknown): NoteError {
  try {
    fn();
  } catch (err) {
    if (err instanceof NoteError) return err;
    throw err;
  }
  throw new Error("expected a NoteError");
}

describe("vault paths", () => {
  test("only relative paths inside the vault are accepted", () => {
    expect(cleanNotePath("Ideas/Returns.md")).toBe("Ideas/Returns.md");
    for (const bad of ["", "  ", "/etc/passwd", "../outside.md", "a/../../b.md", "a//b.md", "./a.md", "a\\b.md", "C:/x.md", "a\0.md", 12, null, undefined]) {
      expect(refusal(() => cleanNotePath(bad)).status).toBe(400);
    }
  });

  test("hidden folders and node_modules are not part of the vault", () => {
    for (const hidden of [".obsidian/app.json", ".git/config", ".trash/Old.md", "a/.secret/b.md", ".env.md", "node_modules/pkg/README.md"]) {
      expect(refusal(() => cleanNotePath(hidden)).code).toBe("invalid");
    }
  });
});

describe("vault safety", () => {
  test("nothing is created by looking", vault((v) => {
    const notes = new NotesVault(v.dir);
    expect(notes.exists()).toBe(false);
    expect(notes.list()).toEqual({ notes: [], attachments: [], folders: [] });
    expect(refusal(() => notes.read("A.md")).status).toBe(404);
    expect(existsSync(v.dir)).toBe(false);
  }));

  test("a symlink can't lead a read or a write out of the vault", vault((v) => {
    const notes = new NotesVault(v.dir);
    notes.create("Inside.md", "in\n");
    const outside = join(v.root, "outside");
    mkdirSync(outside);
    writeFileSync(join(outside, "secret.md"), "secret\n");
    symlinkSync(join(outside, "secret.md"), join(v.dir, "link.md"));
    symlinkSync(outside, join(v.dir, "linked-folder"));

    expect(refusal(() => notes.read("link.md")).message).toContain("outside the vault");
    expect(refusal(() => notes.save("link.md", "changed", hashBytes("secret\n"))).message).toContain("outside the vault");
    expect(refusal(() => notes.read("linked-folder/secret.md")).message).toContain("outside the vault");
    expect(refusal(() => notes.create("linked-folder/new.md", "x")).message).toContain("outside the vault");
    expect(refusal(() => notes.create("link.md", "x")).message).toContain("outside the vault");
    expect(refusal(() => notes.move("Inside.md", "linked-folder/Inside.md")).message).toContain("outside the vault");
    expect(refusal(() => notes.createFolder("linked-folder/sub")).message).toContain("outside the vault");

    expect(readFileSync(join(outside, "secret.md"), "utf8")).toBe("secret\n");
    expect(readdirSync(outside)).toEqual(["secret.md"]);
    // Neither is listed: a linked folder could loop or lead out, and the linked file leads out.
    expect(notes.list().notes.map((n) => n.path)).toEqual(["Inside.md"]);
    expect(notes.list().folders).toEqual([]);
  }));

  test("a link that stays inside the vault is followed, and saving keeps the link", vault((v) => {
    const notes = new NotesVault(v.dir);
    notes.create("Real.md", "one\n");
    symlinkSync(join(v.dir, "Real.md"), join(v.dir, "Alias.md"));
    const read = notes.read("Alias.md");
    notes.save("Alias.md", "two\n", read.hash);
    expect(readFileSync(join(v.dir, "Real.md"), "utf8")).toBe("two\n");
    expect(statSync(join(v.dir, "Alias.md")).isFile()).toBe(true);
    expect(readFileSync(join(v.dir, "Alias.md"), "utf8")).toBe("two\n");
  }));

  test("only .md files are written, and nothing is replaced by a create or a move", vault((v) => {
    const notes = new NotesVault(v.dir);
    expect(refusal(() => notes.create("script.sh", "#!/bin/sh")).code).toBe("not_a_note");
    expect(refusal(() => notes.create("Note", "x")).code).toBe("not_a_note");
    notes.create("A.md", "a");
    notes.create("B.md", "b");
    expect(refusal(() => notes.create("A.md", "again")).code).toBe("exists");
    expect(refusal(() => notes.move("A.md", "B.md")).code).toBe("exists");
    expect(refusal(() => notes.move("A.md", "A.txt")).code).toBe("not_a_note");
    v.write("image.png", new Uint8Array([1, 2, 3]));
    expect(refusal(() => notes.read("image.png")).code).toBe("not_a_note");
    expect(refusal(() => notes.save("image.png", "x", hashBytes(new Uint8Array([1, 2, 3])))).code).toBe("not_a_note");
    expect(refusal(() => notes.trash("image.png")).code).toBe("not_a_note");
    expect(readFileSync(join(v.dir, "A.md"), "utf8")).toBe("a");
    expect(readFileSync(join(v.dir, "B.md"), "utf8")).toBe("b");
  }));

  test("a save leaves no temp file behind and keeps the file's mode", vault((v) => {
    const notes = new NotesVault(v.dir);
    const created = notes.create("Deep/Folder/Note.md", "first\n");
    chmodSync(join(v.dir, "Deep/Folder/Note.md"), 0o600);
    const saved = notes.save("Deep/Folder/Note.md", "second\n", created.hash);
    expect(saved.content).toBe("second\n");
    expect(saved.hash).toBe(hashBytes("second\n"));
    expect(readdirSync(join(v.dir, "Deep/Folder"))).toEqual(["Note.md"]);
    expect(statSync(join(v.dir, "Deep/Folder/Note.md")).mode & 0o777).toBe(0o600);
  }));

  test("a save that changes nothing doesn't touch the file", vault((v) => {
    const notes = new NotesVault(v.dir);
    const created = notes.create("Note.md", "same\n");
    const before = statSync(join(v.dir, "Note.md"));
    const saved = notes.save("Note.md", "same\n", created.hash);
    expect(saved.mtime).toBe(before.mtimeMs);
    expect(statSync(join(v.dir, "Note.md")).ino).toBe(before.ino);
  }));

  test("deleting moves the note to .trash, numbered when the name is taken", vault((v) => {
    const notes = new NotesVault(v.dir);
    notes.create("Ideas/Returns.md", "one");
    expect(notes.trash("Ideas/Returns.md")).toBe(".trash/Returns.md");
    notes.create("Returns.md", "two");
    expect(notes.trash("Returns.md")).toBe(".trash/Returns 1.md");
    expect(readFileSync(join(v.dir, ".trash/Returns.md"), "utf8")).toBe("one");
    expect(readFileSync(join(v.dir, ".trash/Returns 1.md"), "utf8")).toBe("two");
    expect(notes.list().notes).toEqual([]);
    expect(refusal(() => notes.read(".trash/Returns.md")).code).toBe("invalid");
  }));

  test("a move makes the folders it needs and can change only the capitals of a name", vault((v) => {
    const notes = new NotesVault(v.dir);
    notes.create("draft.md", "text");
    expect(notes.move("draft.md", "Archive/2026/Draft.md")).toEqual({ from: "draft.md", to: "Archive/2026/Draft.md" });
    expect(notes.move("Archive/2026/Draft.md", "Archive/2026/DRAFT.md").to).toBe("Archive/2026/DRAFT.md");
    expect(readdirSync(join(v.dir, "Archive/2026"))).toEqual(["DRAFT.md"]);
    expect(notes.read("Archive/2026/DRAFT.md").content).toBe("text");
  }));

  test("an oversized note is refused", vault((v) => {
    const notes = new NotesVault(v.dir);
    expect(refusal(() => notes.create("Big.md", "x".repeat(5 * 1024 * 1024 + 1))).status).toBe(413);
    expect(existsSync(join(v.dir, "Big.md"))).toBe(false);
  }));
});

describe("byte preservation", () => {
  // A file as Obsidian, git or a Windows editor might leave it.
  const samples: Record<string, string> = {
    "crlf.md": "---\r\ntitle: Windows\r\n---\r\n\r\n# Heading\r\n\r\n- [ ] task\r\n",
    "no-trailing-newline.md": "# Title\n\nlast line",
    "trailing-blank-lines.md": "text\n\n\n\n",
    "mixed-endings.md": "one\r\ntwo\nthree\rfour\n",
    "bom.md": "\uFEFF# With a byte order mark\n",
    "odd-spacing.md": "*  loose   list\n\t- tab indented\n\n\n1) item   \n   trailing spaces   \n",
    "frontmatter.md": "---\ntags:   [a,b]\naliases:\n    - Odd   Indent\n---\nBody ~~here~~ ==there==\n",
  };

  test("files Rye only reads are untouched, byte for byte", vault((v) => {
    for (const [path, content] of Object.entries(samples)) v.write(path, content);
    v.write("binary.md", new Uint8Array([0x23, 0x20, 0xff, 0xfe, 0x0a]));
    const before = new Map(readdirSync(v.dir).map((name) => [name, readFileSync(join(v.dir, name))]));

    const service = v.service();
    service.tree();
    for (const path of Object.keys(samples)) {
      expect(service.read(path).content).toBe(samples[path]);
      service.links(path);
    }
    service.search("heading");

    for (const [name, bytes] of before) expect(readFileSync(join(v.dir, name)).equals(bytes)).toBe(true);
    // Nothing was added to the vault either: the index lives beside it.
    expect(readdirSync(v.dir).sort()).toEqual([...before.keys()].sort());
    expect(existsSync(v.dbPath)).toBe(true);
  }));

  test("a save writes exactly the text it was given", vault((v) => {
    const notes = new NotesVault(v.dir);
    for (const [path, content] of Object.entries(samples)) {
      v.write(path, content);
      const read = notes.read(path);
      expect(read.lossy).toBe(false);
      // One character changed in the middle, as an edit would.
      const edited = content.replace("t", "T");
      notes.save(path, edited, read.hash);
      expect(readFileSync(join(v.dir, path)).equals(Buffer.from(edited, "utf8"))).toBe(true);
    }
  }));

  test("a file that isn't valid UTF-8 is flagged, so it is shown and not saved back", vault((v) => {
    v.write("latin1.md", new Uint8Array([0x63, 0x61, 0x66, 0xe9, 0x0a]));
    expect(new NotesVault(v.dir).read("latin1.md").lossy).toBe(true);
    expect(v.service().read("latin1.md").readOnly).toBe("encoding");
    expect(v.service().read("latin1.md").content).toContain("caf");
  }));
});

describe(".gitignore", () => {
  test("the rules people keep vault folders out with", () => {
    const ignored = gitignoreMatcher(["# comment", "drafts/", "*.tmp.md", "/private", "logs/**/debug.md", "!keep.tmp.md", "build"].join("\n"));
    expect(ignored("drafts", true)).toBe(true);
    expect(ignored("a/drafts", true)).toBe(true);
    expect(ignored("drafts", false)).toBe(false);
    expect(ignored("x.tmp.md", false)).toBe(true);
    expect(ignored("a/b/x.tmp.md", false)).toBe(true);
    expect(ignored("keep.tmp.md", false)).toBe(false);
    expect(ignored("private", true)).toBe(true);
    expect(ignored("a/private", true)).toBe(false);
    expect(ignored("logs/a/b/debug.md", false)).toBe(true);
    expect(ignored("logs/debug.md", false)).toBe(true);
    expect(ignored("build", false)).toBe(true);
    expect(ignored("Notes.md", false)).toBe(false);
  });
});
