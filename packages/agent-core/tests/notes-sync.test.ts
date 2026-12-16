import { describe, expect, test } from "bun:test";
import { mkdirSync, readFileSync, renameSync, rmSync, utimesSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import type { NotesEvent } from "@rye/shared";
import { hashBytes, NoteError } from "../src/notes/vault.js";
import type { NotesService } from "../src/notes/service.js";
import { vault } from "./notes-test-utils.js";

function listen(service: NotesService): NotesEvent[] {
  const events: NotesEvent[] = [];
  service.subscribe((event) => events.push(event));
  return events;
}

/** A write from outside Rye, a moment later (so mtime differs even on a coarse clock). */
function outsideWrite(dir: string, path: string, content: string, at: number): void {
  writeFileSync(join(dir, path), content);
  utimesSync(join(dir, path), at / 1000, at / 1000);
}

async function until(done: () => boolean, ms = 4000): Promise<void> {
  const deadline = Date.now() + ms;
  while (!done()) {
    if (Date.now() > deadline) throw new Error("timed out waiting");
    await new Promise((resolve) => setTimeout(resolve, 20));
  }
}

describe("saving against a base", () => {
  test("a stale baseHash is refused with what is on disk, and nothing is written", vault((v) => {
    const service = v.service();
    const opened = service.create("Note.md", "line one\n");
    outsideWrite(v.dir, "Note.md", "line one\nadded in Obsidian\n", Date.now() + 2000);

    let refused: NoteError | undefined;
    try {
      service.save("Note.md", "line one, edited here\n", opened.hash);
    } catch (err) {
      refused = err as NoteError;
    }
    expect(refused).toBeInstanceOf(NoteError);
    expect(refused?.status).toBe(409);
    expect(refused?.code).toBe("conflict");
    expect(refused?.current).toEqual({ content: "line one\nadded in Obsidian\n", hash: hashBytes("line one\nadded in Obsidian\n") });
    expect(readFileSync(join(v.dir, "Note.md"), "utf8")).toBe("line one\nadded in Obsidian\n");

    // Saving on top of what is there now goes through.
    const saved = service.save("Note.md", "merged\n", refused!.current!.hash);
    expect(saved.hash).toBe(hashBytes("merged\n"));
    expect(readFileSync(join(v.dir, "Note.md"), "utf8")).toBe("merged\n");
  }));

  test("the second of two saves from one base loses", vault((v) => {
    const service = v.service();
    const opened = service.create("Note.md", "base\n");
    service.save("Note.md", "tab one\n", opened.hash);
    expect(() => service.save("Note.md", "tab two\n", opened.hash)).toThrow("changed on disk");
    expect(readFileSync(join(v.dir, "Note.md"), "utf8")).toBe("tab one\n");
  }));

  test("a note deleted underneath can't be saved into", vault((v) => {
    const service = v.service();
    const opened = service.create("Note.md", "base\n");
    rmSync(join(v.dir, "Note.md"));
    let code = "";
    try {
      service.save("Note.md", "more\n", opened.hash);
    } catch (err) {
      code = (err as NoteError).code;
    }
    expect(code).toBe("not_found");
  }));
});

describe("changes made outside Rye", () => {
  test("sync takes in an edited, a new, a deleted and a renamed note, and says which", vault((v) => {
    const service = v.service();
    service.create("Keep.md", "# Keep\n");
    service.create("Edit.md", "before\n");
    service.create("Gone.md", "going\n");
    service.create("Old name.md", "same text, new place [[Keep]]\n");
    const events = listen(service);
    expect(service.search("before").map((h) => h.path)).toEqual(["Edit.md"]);

    const later = Date.now() + 2000;
    outsideWrite(v.dir, "Edit.md", "after the pull\n", later);
    outsideWrite(v.dir, "New.md", "fresh [[Keep]]\n", later);
    rmSync(join(v.dir, "Gone.md"));
    mkdirSync(join(v.dir, "Moved"));
    renameSync(join(v.dir, "Old name.md"), join(v.dir, "Moved/New name.md"));

    service.sync();
    // In whatever order the folder was read.
    const byType = (list: NotesEvent[]) => [...list].sort((a, b) => a.type.localeCompare(b.type));
    expect(byType(events)).toEqual(byType([
      { type: "changed", path: "Edit.md", hash: hashBytes("after the pull\n") },
      { type: "moved", from: "Old name.md", to: "Moved/New name.md", hash: hashBytes("same text, new place [[Keep]]\n") },
      { type: "added", path: "New.md", hash: hashBytes("fresh [[Keep]]\n") },
      { type: "removed", path: "Gone.md" },
    ]));
    expect(service.tree().notes.map((n) => n.path)).toEqual(["Edit.md", "Keep.md", "Moved/New name.md", "New.md"]);
    expect(service.search("before")).toEqual([]);
    expect(service.search("pull").map((h) => h.path)).toEqual(["Edit.md"]);
    expect(service.links("Keep.md").backlinks.map((l) => l.path)).toEqual(["Moved/New name.md", "New.md"]);

    // Nothing more to report the second time.
    events.length = 0;
    service.sync();
    expect(events).toEqual([]);
  }));

  test("a file touched without changing (a checkout) is not announced", vault((v) => {
    const service = v.service();
    service.create("Note.md", "text\n");
    const events = listen(service);
    outsideWrite(v.dir, "Note.md", "text\n", Date.now() + 5000);
    service.sync();
    expect(events).toEqual([]);
  }));

  test("Rye's own writes are announced once, with the hash a tab can compare", vault((v) => {
    const service = v.service();
    const events = listen(service);
    const created = service.create("Note.md", "one\n");
    const saved = service.save("Note.md", "two\n", created.hash);
    service.move("Note.md", "Renamed.md");
    service.remove("Renamed.md");
    service.sync();
    expect(events).toEqual([
      { type: "added", path: "Note.md", hash: created.hash },
      { type: "changed", path: "Note.md", hash: saved.hash },
      { type: "moved", from: "Note.md", to: "Renamed.md", hash: saved.hash },
      { type: "removed", path: "Renamed.md" },
    ]);
  }));

  test("the watcher notices an outside edit without anyone asking", vault(async (v) => {
    const service = v.service({ watch: true, settleMs: 30 });
    service.create("Note.md", "from Rye\n");
    const events = listen(service);
    // Give the watcher a moment to be listening before the outside change.
    await new Promise((resolve) => setTimeout(resolve, 150));
    outsideWrite(v.dir, "Note.md", "from another program\n", Date.now() + 2000);
    writeFileSync(join(v.dir, "Dropped in.md"), "new file\n");
    await until(() => events.length >= 2);
    expect(events).toContainEqual({ type: "changed", path: "Note.md", hash: hashBytes("from another program\n") });
    expect(events).toContainEqual({ type: "added", path: "Dropped in.md", hash: hashBytes("new file\n") });
    // And a save based on the version from before it is refused.
    expect(() => service.save("Note.md", "mine\n", hashBytes("from Rye\n"))).toThrow("changed on disk");
  }));
});
