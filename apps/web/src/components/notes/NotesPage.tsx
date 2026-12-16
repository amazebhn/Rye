import React, { useCallback, useEffect, useMemo, useRef, useState } from "react";
import { ArrowDownAZ, Check, ChevronLeft, Clock3, Copy, FolderInput, FolderPlus, ListTree, MoreHorizontal, NotebookPen, PanelRight, PencilLine, Plus, Search, Trash2 } from "lucide-react";
import {
  isNotePath,
  linkCatalog,
  noteFolder,
  noteName,
  notePathForLink,
  parseWikiLink,
  resolveNoteLink,
  type NoteFile,
  type NoteLinks,
  type NotesTree as VaultTree,
} from "@rye/shared";
import "../../styles/notes.css";
import CodeMenu from "../code/CodeMenu";
import { ListPage } from "../shared/ListPageHeader";
import { SheetOptions } from "../shared/MobileListControls";
import Modal, { ModalCancelButton } from "../shared/Modal";
import SidebarButton from "../shell/SidebarButton";
import { attachmentUrl, createNote, createNoteFolder, fetchNote, fetchNoteLinks, fetchNoteOutline, fetchNotesTree, moveNote, NotesApiError, subscribeNotesEvents, trashNote } from "../../utils/notesApi";
import { useSyncRefresh } from "../../utils/sync";
import { useIsMobile } from "../../utils/viewport";
import { isImagePath } from "./editor/blocks";
import type { CompletionData } from "./editor/completions";
import type { LinkClick } from "./editor/livePreviewPlugin";
import NoteEditor, { type NoteEditorHandle, type OutlineEntry } from "./editor/NoteEditor";
import NotePrint from "./NotePrint";
import NoteSide from "./NoteSide";
import { NoteSession, type SaveState } from "./noteSession";
import NotesTree, { type NotesSort } from "./NotesTree";

export interface NotesPageProps {
  /** The note open (its path in the vault), or null for the page itself. */
  path: string | null;
  /** A line to bring into view (a search hit), with the find bar open on `find` there; a new `token` asks again. */
  focus?: { line: number; token: number; find?: string } | null;
  onNavigate: (path: string | null, mode?: "push" | "replace") => void;
}

type OpenNote =
  | { status: "none" }
  | { status: "loading"; path: string }
  /** `mount` changes when the editor has to start over from `file` (a version it couldn't take in place). */
  | { status: "ready"; path: string; file: NoteFile; mount: number }
  | { status: "missing"; path: string }
  | { status: "error"; path: string; message: string };

interface UiPrefs {
  sort: NotesSort;
  side: boolean;
  /** Folders opened or closed by hand; the rest follow the default. */
  folders: Record<string, boolean>;
}

const PREFS_KEY = "rye.notes-ui";
const LAST_NOTE_KEY = "rye.notes-last";
/** A vault with more folders than this starts with them closed. */
const OPEN_FOLDERS_UP_TO = 30;

function readPrefs(): UiPrefs {
  const prefs: UiPrefs = { sort: "name", side: true, folders: {} };
  try {
    const stored = JSON.parse(window.localStorage.getItem(PREFS_KEY) ?? "null") as Partial<UiPrefs> | null;
    if (stored?.sort === "recent") prefs.sort = "recent";
    if (stored?.side === false) prefs.side = false;
    if (stored?.folders && typeof stored.folders === "object") prefs.folders = stored.folders;
  } catch {
    // Unreadable or unavailable storage: the defaults.
  }
  return prefs;
}

function remember(key: string, value: string) {
  try {
    window.localStorage.setItem(key, value);
  } catch {
    // The choice just isn't remembered.
  }
}

const SAVE_LABELS: Record<SaveState, string> = {
  saved: "Saved",
  edited: "Edited",
  saving: "Saving…",
  failed: "Not saved · retrying",
  conflict: "Changed on disk",
  gone: "Not on disk",
};

/** What a file or folder name can't hold, here or in Obsidian. */
const BAD_NAME = /[\\/:*?"<>|#^[\]]/;

function nameProblem(name: string): string | null {
  if (!name.trim()) return "Give it a name.";
  if (BAD_NAME.test(name)) return 'A name can\'t contain \\ / : * ? " < > | # ^ [ ]';
  if (name.trim().startsWith(".")) return "A name can't start with a dot.";
  return null;
}

const messageOf = (err: unknown) => (err instanceof Error ? err.message : String(err));

/**
 * The Notes page (docs/design/notes.md §7): the vault's tree, the note being edited and, beside
 * it, its outline and backlinks. On a phone the tree is the page and a note fills the screen.
 *
 * The vault is the server's (`/notes/`); this page holds no copy of a note beyond the one open in
 * the editor, and follows `/notes/events` so a change made in Obsidian, by git or in another tab
 * shows up without a reload.
 */
export default function NotesPage({ path, focus = null, onNavigate }: NotesPageProps) {
  const isMobile = useIsMobile();
  const [tree, setTree] = useState<VaultTree | null>(null);
  const [treeError, setTreeError] = useState<string | null>(null);
  const [prefs, setPrefs] = useState<UiPrefs>(readPrefs);
  const [filter, setFilter] = useState("");
  const [note, setNote] = useState<OpenNote>(path ? { status: "loading", path } : { status: "none" });
  const [saveState, setSaveState] = useState<SaveState>("saved");
  const [outline, setOutline] = useState<OutlineEntry[]>([]);
  const [links, setLinks] = useState<NoteLinks | null>(null);
  // The note's name while it is being edited in the header. The ref is what a commit reads, so the
  // blur that follows Enter (the field going away) doesn't rename a second time.
  const [renaming, setRenamingState] = useState<string | null>(null);
  const renamingRef = useRef<string | null>(null);
  const setRenaming = useCallback((value: string | null) => {
    renamingRef.current = value;
    setRenamingState(value);
  }, []);
  /** Bumped to read the open note from disk again (it was just created at this address). */
  const [reload, setReload] = useState(0);
  const [notice, setNotice] = useState<string | null>(null);
  const [dialog, setDialog] = useState<{ kind: "delete" | "move"; path: string } | { kind: "folder" } | { kind: "around" } | null>(null);
  const [folderName, setFolderName] = useState("");

  const editorRef = useRef<NoteEditorHandle>(null);
  /** What prints: the editor's text as it is now, saved or not (NotePrint). */
  const printText = useCallback(() => editorRef.current?.getDoc() ?? null, []);
  const sessionRef = useRef<NoteSession | null>(null);
  const navigateRef = useRef(onNavigate);
  useEffect(() => {
    navigateRef.current = onNavigate;
  });
  /** A line or heading to show once the note it belongs to is in the editor. */
  const jumpRef = useRef<{ path: string; line?: number; heading?: string; find?: string } | null>(null);
  /** A note just created here: its name is offered for editing as soon as it opens. */
  const nameOnOpenRef = useRef<string | null>(null);
  const treeJson = useRef("");

  const updatePrefs = useCallback((change: Partial<UiPrefs>) => {
    setPrefs((current) => {
      const next = { ...current, ...change };
      remember(PREFS_KEY, JSON.stringify(next));
      return next;
    });
  }, []);

  // ── The vault ──────────────────────────────────────────────────────────

  const refreshTree = useCallback(async () => {
    try {
      const next = await fetchNotesTree();
      const json = JSON.stringify(next);
      // The same tree again changes nothing, so the editor isn't handed new suggestions for no reason.
      if (json !== treeJson.current) {
        treeJson.current = json;
        setTree(next);
      }
      setTreeError(null);
    } catch (err) {
      setTreeError(messageOf(err));
    }
  }, []);

  const refreshLinks = useCallback(() => {
    const open = sessionRef.current?.path;
    if (!open) return;
    fetchNoteLinks(open)
      .then((found) => {
        if (sessionRef.current?.path === open) setLinks(found);
      })
      .catch(() => {});
  }, []);

  useEffect(() => {
    void refreshTree();
  }, [refreshTree]);

  useEffect(() => {
    let timer: number | undefined;
    const soon = () => {
      window.clearTimeout(timer);
      timer = window.setTimeout(() => {
        void refreshTree();
        refreshLinks();
      }, 250);
    };
    const off = subscribeNotesEvents(
      (event) => {
        soon();
        const session = sessionRef.current;
        if (!session) return;
        if (event.type === "moved" && event.from === session.path) navigateRef.current(event.to, "replace");
        else if ((event.type === "changed" || event.type === "added") && event.path === session.path) void session.diskChanged(event.hash);
        else if (event.type === "removed" && event.path === session.path) void session.diskChanged();
      },
      () => {
        soon();
        void sessionRef.current?.diskChanged();
      },
    );
    return () => {
      off();
      window.clearTimeout(timer);
    };
  }, [refreshTree, refreshLinks]);

  // Another tab changed something, or this one was looked at again.
  useSyncRefresh("notes", () => {
    void refreshTree();
    refreshLinks();
    void sessionRef.current?.diskChanged();
  });

  // ── The open note ──────────────────────────────────────────────────────

  useEffect(() => {
    setOutline([]);
    setLinks(null);
    setRenaming(null);
    setSaveState("saved");
    if (!path) {
      setNote({ status: "none" });
      return;
    }
    let cancelled = false;
    setNote({ status: "loading", path });
    fetchNote(path)
      .then((file) => {
        if (cancelled) return;
        sessionRef.current = new NoteSession(file, {
          editor: () => editorRef.current,
          onState: setSaveState,
          onFile: (fresh, reopened) => {
            setNote((current) => (current.status === "ready" && current.path === fresh.path ? { ...current, file: fresh, mount: current.mount + (reopened ? 1 : 0) } : current));
            refreshLinks();
          },
        });
        remember(LAST_NOTE_KEY, file.path);
        setNote({ status: "ready", path, file, mount: 0 });
        if (nameOnOpenRef.current === file.path) {
          nameOnOpenRef.current = null;
          setRenaming(noteName(file.path));
        }
        refreshLinks();
      })
      .catch((err: unknown) => {
        if (cancelled) return;
        setNote(err instanceof NotesApiError && err.status === 404 ? { status: "missing", path } : { status: "error", path, message: messageOf(err) });
      });
    return () => {
      cancelled = true;
      // Leaving the note: what isn't saved yet goes out now.
      sessionRef.current?.close();
      sessionRef.current = null;
    };
  }, [path, reload, refreshLinks, setRenaming]);

  // A tab being closed or hidden saves too.
  useEffect(() => {
    const flush = () => {
      if (document.visibilityState === "hidden") void sessionRef.current?.flush(true);
    };
    const leave = () => void sessionRef.current?.flush(true);
    document.addEventListener("visibilitychange", flush);
    window.addEventListener("pagehide", leave);
    return () => {
      document.removeEventListener("visibilitychange", flush);
      window.removeEventListener("pagehide", leave);
    };
  }, []);

  // A wide screen opens Notes on the note that was open last.
  const reopened = useRef(false);
  useEffect(() => {
    if (reopened.current || !tree) return;
    reopened.current = true;
    if (path || isMobile) return;
    let last: string | null = null;
    try {
      last = window.localStorage.getItem(LAST_NOTE_KEY);
    } catch {
      last = null;
    }
    if (last && tree.notes.some((entry) => entry.path === last)) onNavigate(last, "replace");
  }, [tree, path, isMobile, onNavigate]);

  // A line asked for from outside (a search hit).
  useEffect(() => {
    if (focus && path) jumpRef.current = { path, line: focus.line, find: focus.find };
  }, [focus, path]);

  const ready = note.status === "ready" ? note : null;
  const readyKey = ready ? `${ready.path}:${ready.mount}` : "";
  useEffect(() => {
    const jump = jumpRef.current;
    if (!ready || !jump || jump.path !== ready.path) return;
    jumpRef.current = null;
    const wanted = jump.heading?.toLowerCase();
    const line = jump.line ?? ready.file.outline.find((heading) => heading.text.toLowerCase() === wanted)?.line;
    if (line === undefined) return;
    // After the editor has mounted and drawn. A search hit opens the find bar on its query, at the match on that line.
    const find = jump.find;
    const frame = window.requestAnimationFrame(() => (find ? editorRef.current?.findAt(find, line) : editorRef.current?.goToLine(line)));
    return () => window.cancelAnimationFrame(frame);
    // `focus` is here so a second hit in the note already open is followed too.
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [readyKey, focus?.token]);

  const open = useCallback(
    (target: string, at?: { line?: number; heading?: string }) => {
      if (at?.line !== undefined || at?.heading) jumpRef.current = { path: target, ...at };
      if (target === path) {
        const jump = jumpRef.current;
        jumpRef.current = null;
        const wanted = jump?.heading?.toLowerCase();
        const line = jump?.line ?? outline.find((heading) => heading.text.toLowerCase() === wanted)?.line;
        if (line !== undefined) editorRef.current?.goToLine(line);
        return;
      }
      onNavigate(target);
    },
    [path, outline, onNavigate],
  );

  // ── What the editor needs from the vault ───────────────────────────────

  const catalog = useMemo(() => (tree ? linkCatalog(tree.notes, tree.attachments.map((file) => file.path)) : null), [tree]);
  const linkExists = useCallback((target: string) => !catalog || !path || resolveNoteLink(catalog, target, path) !== null, [catalog, path]);
  // A picture the note names (`![[a.png]]`, `![](pics/a.png)`), found the way links are, served from the vault.
  const resolveImage = useCallback(
    (target: string) => {
      const found = catalog && path ? resolveNoteLink(catalog, target, path) : null;
      return found && isImagePath(found) ? attachmentUrl(found) : null;
    },
    [catalog, path],
  );
  const completion = useMemo<CompletionData>(() => ({ path: path ?? "", notes: tree?.notes ?? [], tags: tree?.tags ?? [], outline: fetchNoteOutline }), [tree, path]);

  const fail = useCallback((err: unknown) => {
    setNotice(messageOf(err));
  }, []);
  useEffect(() => {
    if (!notice) return;
    const timer = window.setTimeout(() => setNotice(null), 6000);
    return () => window.clearTimeout(timer);
  }, [notice]);

  const onLink = useCallback(
    (link: LinkClick) => {
      if (!path) return;
      const parts = link.kind === "wikilink" ? parseWikiLink(link.target) : null;
      if (link.kind === "url") {
        if (/^(https?:|mailto:)/i.test(link.target)) {
          window.open(link.target, "_blank", "noopener,noreferrer");
          return;
        }
        // Any other scheme is not followed; no scheme at all is a file in the vault.
        if (/^[a-z][a-z0-9+.-]*:/i.test(link.target)) return;
      }
      let target = parts ? parts.target : link.target.split("#")[0];
      const heading = parts ? parts.heading : link.target.split("#")[1];
      if (!parts) {
        try {
          target = decodeURIComponent(target);
        } catch {
          // Taken as written.
        }
      }
      if (!target) {
        if (heading) open(path, { heading });
        return;
      }
      const found = catalog ? resolveNoteLink(catalog, target, path) : null;
      if (found) {
        if (isNotePath(found)) open(found, heading ? { heading } : undefined);
        else window.open(attachmentUrl(found), "_blank", "noopener,noreferrer");
        return;
      }
      // A link to a note that doesn't exist yet makes it, as in Obsidian.
      const fresh = notePathForLink(target);
      if (!fresh) return;
      createNote(fresh)
        .then(async (file) => {
          await refreshTree();
          onNavigate(file.path);
        })
        .catch(fail);
    },
    [path, catalog, open, onNavigate, refreshTree, fail],
  );

  // ── Changing the vault ─────────────────────────────────────────────────

  const isFolderOpen = useCallback(
    (folder: string) => {
      const chosen = prefs.folders[folder];
      if (chosen !== undefined) return chosen;
      // The folders above the open note are open; the rest, when the vault is small enough to show whole.
      if (path && path.startsWith(`${folder}/`)) return true;
      return (tree?.folders.length ?? 0) <= OPEN_FOLDERS_UP_TO;
    },
    [prefs.folders, path, tree],
  );
  const toggleFolder = (folder: string) => updatePrefs({ folders: { ...prefs.folders, [folder]: !isFolderOpen(folder) } });

  const createIn = async (folder: string) => {
    const taken = new Set((tree?.notes ?? []).map((entry) => entry.path.toLowerCase()));
    const prefix = folder ? `${folder}/` : "";
    for (let n = 0; n < 200; n++) {
      const candidate = `${prefix}Untitled${n ? ` ${n}` : ""}.md`;
      if (taken.has(candidate.toLowerCase())) continue;
      try {
        const file = await createNote(candidate);
        if (folder) updatePrefs({ folders: { ...prefs.folders, [folder]: true } });
        nameOnOpenRef.current = file.path;
        await refreshTree();
        onNavigate(file.path);
        return;
      } catch (err) {
        // Taken after all (made elsewhere a moment ago): the next number.
        if (err instanceof NotesApiError && err.code === "exists") continue;
        fail(err);
        return;
      }
    }
  };

  const move = async (from: string, to: string) => {
    if (from === to) return;
    try {
      if (sessionRef.current?.path === from) await sessionRef.current.flush();
      const moved = await moveNote(from, to);
      await refreshTree();
      if (path === from) onNavigate(moved.to, "replace");
    } catch (err) {
      fail(err);
    }
  };

  const commitRename = () => {
    const typed = renamingRef.current;
    if (typed === null || !path) return;
    const name = typed.trim();
    setRenaming(null);
    if (name === noteName(path)) {
      editorRef.current?.focus();
      return;
    }
    const problem = nameProblem(name);
    if (problem) {
      setNotice(problem);
      return;
    }
    const folder = noteFolder(path);
    void move(path, `${folder ? `${folder}/` : ""}${name}.md`);
  };

  const remove = async (target: string) => {
    setDialog(null);
    try {
      if (sessionRef.current?.path === target) await sessionRef.current.flush();
      await trashNote(target);
      if (path === target) {
        try {
          window.localStorage.removeItem(LAST_NOTE_KEY);
        } catch {
          // Nothing to forget.
        }
        onNavigate(null, "replace");
      }
      await refreshTree();
    } catch (err) {
      fail(err);
    }
  };

  const addFolder = async (event: React.FormEvent) => {
    event.preventDefault();
    const name = folderName.trim().replace(/^\/+|\/+$/g, "");
    const problem = name.split("/").map(nameProblem).find(Boolean);
    if (problem) {
      setNotice(problem);
      return;
    }
    setDialog(null);
    try {
      const created = await createNoteFolder(name);
      updatePrefs({ folders: { ...prefs.folders, [created.path]: true } });
      await refreshTree();
    } catch (err) {
      fail(err);
    }
  };

  // ── Pieces ─────────────────────────────────────────────────────────────

  const hasNotes = (tree?.notes.length ?? 0) > 0 || (tree?.folders.length ?? 0) > 0;
  const treeBody = !tree ? (
    treeError ? <p className="notes-tree-empty">Notes couldn't be read: {treeError}</p> : null
  ) : !hasNotes && tree.attachments.length === 0 ? (
    <p className="notes-tree-empty">No notes yet.</p>
  ) : (
    <NotesTree
      tree={tree}
      activePath={path}
      filter={filter}
      sort={prefs.sort}
      isOpen={isFolderOpen}
      onToggleFolder={toggleFolder}
      onOpen={(target) => open(target)}
      onNewIn={(folder) => void createIn(folder)}
      onMove={isMobile ? undefined : (from, folder) => void move(from, `${folder ? `${folder}/` : ""}${noteName(from)}.md`)}
    />
  );

  const vaultLine = tree && (
    <p className="notes-vault" title={tree.vault.dir}>
      {tree.vault.obsidian ? "Obsidian vault · " : ""}
      {tree.vault.dir.split("/").filter(Boolean).slice(-2).join("/")}
    </p>
  );

  const dialogs = (
    <>
      {dialog?.kind === "delete" && (
        <Modal
          title={`Delete “${noteName(dialog.path)}”?`}
          description="The note moves to the vault's .trash folder, where it can be found again."
          className="sidebar-rename-modal modal--compact"
          onClose={() => setDialog(null)}
          footer={
            <>
              <ModalCancelButton autoFocus />
              <button type="button" className="btn btn--danger btn--sm" onClick={() => void remove(dialog.path)}>
                Delete note
              </button>
            </>
          }
        >
          {null}
        </Modal>
      )}
      {dialog?.kind === "move" && tree && (
        <Modal title={`Move “${noteName(dialog.path)}”`} description="Choose the folder it goes in." className="sidebar-rename-modal modal--compact" onClose={() => setDialog(null)}>
          <div className="notes-folder-list" role="listbox" aria-label="Folders">
            {["", ...tree.folders].map((folder) => {
              const current = noteFolder(dialog.path) === folder;
              return (
                <button
                  key={folder || "/"}
                  type="button"
                  role="option"
                  aria-selected={current}
                  className="sidebar-dropdown-item"
                  disabled={current}
                  onClick={() => {
                    setDialog(null);
                    void move(dialog.path, `${folder ? `${folder}/` : ""}${noteName(dialog.path)}.md`);
                  }}
                >
                  <FolderInput size={15} aria-hidden="true" />
                  <span className="sidebar-dropdown-label">{folder || "Vault (top level)"}</span>
                  {current && <Check size={14} className="sidebar-dropdown-chevron" aria-hidden="true" />}
                </button>
              );
            })}
          </div>
        </Modal>
      )}
      {dialog?.kind === "folder" && (
        <Modal
          title="New folder"
          description="A folder in the vault. Use / to make one inside another."
          className="sidebar-rename-modal modal--compact"
          onClose={() => setDialog(null)}
          lockBackdrop
          footer={
            <>
              <ModalCancelButton />
              <button type="submit" form="notes-folder-form" className="btn btn--primary btn--sm" disabled={!folderName.trim()}>
                Create folder
              </button>
            </>
          }
        >
          <form id="notes-folder-form" className="sidebar-rename-form" onSubmit={(event) => void addFolder(event)}>
            <label className="sidebar-rename-label" htmlFor="notes-folder-name">
              Folder name
            </label>
            <input id="notes-folder-name" className="sidebar-rename-modal-input" value={folderName} onChange={(event) => setFolderName(event.target.value)} autoFocus />
          </form>
        </Modal>
      )}
      {dialog?.kind === "around" && ready && (
        <Modal title="Outline and backlinks" className="modal--compact notes-around-modal" onClose={() => setDialog(null)}>
          <div className="notes-side-body">
            <NoteSide
              outline={outline}
              links={links}
              onGoToLine={(line) => {
                setDialog(null);
                editorRef.current?.goToLine(line);
              }}
              onOpen={(target, line) => {
                setDialog(null);
                open(target, { line });
              }}
            />
          </div>
        </Modal>
      )}
    </>
  );

  // Phone: the tree is the page, as a list page.
  if (isMobile && !path) {
    return (
      <ListPage
        id="notes-title"
        title="Notes"
        description="Markdown notes kept as files in a folder on this machine."
        query={filter}
        onQueryChange={setFilter}
        searchPlaceholder="Filter notes…"
        searchLabel="Filter notes"
        primary={{ label: "New", icon: Plus, onClick: () => void createIn("") }}
        mobileFilters={
          <SheetOptions
            label="Sort"
            value={prefs.sort}
            onChange={(sort: NotesSort) => updatePrefs({ sort })}
            options={[
              { value: "name", label: "Name", icon: ArrowDownAZ },
              { value: "recent", label: "Recent", icon: Clock3 },
            ]}
          />
        }
        mobileActiveFilters={prefs.sort === "name" ? 0 : 1}
        onResetFilters={() => updatePrefs({ sort: "name" })}
        onRefresh={refreshTree}
        mobileHidden={dialog !== null}
      >
        <div className="notes-phone-tree">
          {treeBody}
          {vaultLine}
        </div>
        {notice && <div className="notes-bar notes-bar--error" role="alert">{notice}</div>}
        {dialogs}
      </ListPage>
    );
  }

  const folders = path ? noteFolder(path).split("/").filter(Boolean) : [];
  const name = path ? noteName(path) : "";
  const readOnly = ready?.file.readOnly === "encoding";
  const session = sessionRef.current;
  const showSide = !isMobile && prefs.side && !!path;

  const bar =
    notice !== null ? (
      <div className="notes-bar notes-bar--error" role="alert">
        <span>{notice}</span>
        <button type="button" className="btn btn--ghost btn--sm" onClick={() => setNotice(null)}>Dismiss</button>
      </div>
    ) : saveState === "conflict" && session ? (
      <div className="notes-bar" role="alert">
        <span>This note changed on disk while you were editing.</span>
        <button type="button" className="btn btn--ghost btn--sm" onClick={() => session.useDisk()}>Use the version on disk</button>
        <button type="button" className="btn btn--primary btn--sm" onClick={() => void session.keepMine()}>Keep mine</button>
      </div>
    ) : saveState === "gone" && session ? (
      <div className="notes-bar" role="alert">
        <span>This note is no longer on disk: it was deleted or moved outside Rye.</span>
        <button type="button" className="btn btn--ghost btn--sm" onClick={() => onNavigate(null, "replace")}>Close</button>
        <button type="button" className="btn btn--primary btn--sm" onClick={() => void session.restore().then(refreshTree).catch(fail)}>Save it again</button>
      </div>
    ) : readOnly ? (
      <div className="notes-bar">
        <span>This file isn't valid UTF-8, so it is shown read-only: saving it from here would change it.</span>
      </div>
    ) : null;

  const main = (
    <section className="notes-main" aria-label={path ? name : "Notes"}>
      <header className="notes-head">
        {isMobile && (
          <button type="button" className="artifacts-icon-btn notes-back" onClick={() => onNavigate(null)} aria-label="Back to notes" title="Notes">
            <ChevronLeft size={20} aria-hidden="true" />
          </button>
        )}
        {path ? (
          <nav className="notes-crumbs" aria-label="Path">
            {!isMobile &&
              folders.map((folder, index) => (
                <React.Fragment key={`${index}:${folder}`}>
                  <span className="notes-crumb">{folder}</span>
                  <span className="notes-crumb-sep" aria-hidden="true">/</span>
                </React.Fragment>
              ))}
            {renaming !== null ? (
              <input
                className="notes-crumb-input"
                value={renaming}
                aria-label="Note name"
                autoFocus
                onFocus={(event) => event.currentTarget.select()}
                onChange={(event) => setRenaming(event.target.value)}
                onBlur={commitRename}
                onKeyDown={(event) => {
                  if (event.key === "Enter") {
                    event.preventDefault();
                    commitRename();
                  } else if (event.key === "Escape") {
                    event.preventDefault();
                    event.stopPropagation();
                    setRenaming(null);
                    editorRef.current?.focus();
                  }
                }}
              />
            ) : (
              <button type="button" className="notes-crumb-name" onClick={() => ready && !readOnly && setRenaming(name)} title="Rename">
                {name}
              </button>
            )}
          </nav>
        ) : (
          <span className="notes-crumbs" />
        )}
        {ready && (
          <span className={`notes-save${saveState === "failed" || saveState === "conflict" || saveState === "gone" ? " is-warning" : ""}`} aria-live="polite">
            {readOnly ? "Read-only" : SAVE_LABELS[saveState]}
          </span>
        )}
        {!isMobile && path && (
          <button
            type="button"
            className={`artifacts-icon-btn${prefs.side ? " active" : ""}`}
            onClick={() => updatePrefs({ side: !prefs.side })}
            aria-pressed={prefs.side}
            aria-label="Outline and backlinks"
            title="Outline and backlinks"
          >
            <PanelRight size={16} aria-hidden="true" />
          </button>
        )}
        {ready && (
          <CodeMenu label="Note actions" trigger={<MoreHorizontal size={17} aria-hidden="true" />}>
            {(close) => (
              <>
                {isMobile && (
                  <button type="button" role="menuitem" className="sidebar-dropdown-item" onClick={() => { close(); setDialog({ kind: "around" }); }}>
                    <ListTree aria-hidden="true" />
                    <span>Outline and backlinks</span>
                  </button>
                )}
                <button type="button" role="menuitem" className="sidebar-dropdown-item" disabled={readOnly} onClick={() => { close(); setRenaming(name); }}>
                  <PencilLine aria-hidden="true" />
                  <span>Rename</span>
                </button>
                <button type="button" role="menuitem" className="sidebar-dropdown-item" onClick={() => { close(); setDialog({ kind: "move", path: ready.path }); }}>
                  <FolderInput aria-hidden="true" />
                  <span>Move to…</span>
                </button>
                <button type="button" role="menuitem" className="sidebar-dropdown-item" onClick={() => { close(); void navigator.clipboard?.writeText(ready.path).catch(() => {}); }}>
                  <Copy aria-hidden="true" />
                  <span>Copy path</span>
                </button>
                <div className="sidebar-dropdown-separator" role="separator" />
                <button type="button" role="menuitem" className="sidebar-dropdown-item danger" onClick={() => { close(); setDialog({ kind: "delete", path: ready.path }); }}>
                  <Trash2 aria-hidden="true" />
                  <span>Delete…</span>
                </button>
              </>
            )}
          </CodeMenu>
        )}
      </header>
      {/* The header spans the note and the column beside it; the column's button is at its far end. */}
      <div className="notes-columns">
        <div className="notes-body">
        {bar}
        {ready && <NotePrint getText={printText} resolveImage={resolveImage} />}
        {ready ? (
          <NoteEditor
            key={readyKey}
            ref={editorRef}
            initialDoc={ready.file.content}
            readOnly={readOnly || saveState === "gone"}
            // An empty note is there to be written in. One with text opens as a document: nothing is
            // raw until it is clicked into.
            autoFocus={ready.file.content === "" && renaming === null}
            label={name}
            completion={completion}
            linkExists={linkExists}
            resolveImage={resolveImage}
            onChange={() => sessionRef.current?.changed()}
            onBlur={() => void sessionRef.current?.flush()}
            onLink={onLink}
            onOutline={setOutline}
          />
        ) : note.status === "missing" ? (
          <div className="sop-panel-zero notes-zero">
            <NotebookPen size={32} className="sop-panel-zero-icon" />
            <p>There is no note at “{note.path}”.</p>
            <button type="button" className="btn btn--primary btn--sm" onClick={() => void createNote(note.path).then(() => { setReload((n) => n + 1); return refreshTree(); }).catch(fail)}>
              Create it
            </button>
          </div>
        ) : note.status === "error" ? (
          <div className="sop-panel-zero notes-zero">
            <p>This note couldn't be opened.</p>
            <p className="sop-panel-zero-sub">{note.message}</p>
          </div>
        ) : note.status === "none" && tree ? (
          <div className="sop-panel-zero notes-zero">
            <NotebookPen size={32} className="sop-panel-zero-icon" />
            <p>{hasNotes ? "Choose a note, or start a new one." : "No notes yet."}</p>
            <p className="sop-panel-zero-sub">
              Notes are Markdown files in a folder on this machine{tree.vault.dir ? ` (${tree.vault.dir})` : ""}. Set <code>[notes] dir</code> in config.toml to use an Obsidian vault here.
            </p>
            <button type="button" className="btn btn--primary btn--sm" onClick={() => void createIn("")}>
              New note
            </button>
          </div>
        ) : null}
        </div>
        {showSide && (
          <aside className="notes-side" aria-label="Outline and backlinks">
            <div className="notes-side-body">
              {ready && <NoteSide outline={outline} links={links} onGoToLine={(line) => editorRef.current?.goToLine(line)} onOpen={(target, line) => open(target, { line })} />}
            </div>
          </aside>
        )}
      </div>
    </section>
  );

  if (isMobile) {
    return (
      <div className="notes-page notes-page--phone">
        {main}
        {dialogs}
      </div>
    );
  }

  return (
    <div className="notes-page">
      <aside className="notes-pane" aria-label="Notes">
        <div className="notes-pane-head">
          <SidebarButton />
          <h2 className="sop-panel-title">Notes</h2>
          <div className="notes-pane-tools">
            <CodeMenu label="Sort notes" align="left" trigger={prefs.sort === "recent" ? <Clock3 size={16} aria-hidden="true" /> : <ArrowDownAZ size={16} aria-hidden="true" />}>
              {(close) =>
                (
                  [
                    ["name", "By name", ArrowDownAZ],
                    ["recent", "Recently changed", Clock3],
                  ] as const
                ).map(([value, label, Icon]) => (
                  <button key={value} type="button" role="menuitemradio" aria-checked={prefs.sort === value} className="sidebar-dropdown-item" onClick={() => { close(); updatePrefs({ sort: value }); }}>
                    <Icon aria-hidden="true" />
                    <span>{label}</span>
                    {prefs.sort === value && <Check className="sidebar-dropdown-chevron" aria-hidden="true" />}
                  </button>
                ))
              }
            </CodeMenu>
            <button type="button" className="artifacts-icon-btn" onClick={() => { setFolderName(""); setDialog({ kind: "folder" }); }} aria-label="New folder" title="New folder">
              <FolderPlus size={16} aria-hidden="true" />
            </button>
            <button type="button" className="artifacts-icon-btn" onClick={() => void createIn(path ? noteFolder(path) : "")} aria-label="New note" title="New note">
              <Plus size={17} aria-hidden="true" />
            </button>
          </div>
        </div>
        <div className="sop-search-wrap notes-filter">
          <Search size={13} className="sop-search-icon" aria-hidden="true" />
          <input className="sop-search-input" placeholder="Filter notes…" value={filter} onChange={(event) => setFilter(event.target.value)} aria-label="Filter notes" />
        </div>
        <div className="notes-pane-body">{treeBody}</div>
        {vaultLine}
      </aside>
      {main}
      {dialogs}
    </div>
  );
}
