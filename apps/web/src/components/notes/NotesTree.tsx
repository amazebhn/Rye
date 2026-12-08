import React, { useMemo, useState } from "react";
import { ChevronRight, FileImage, FilePlus2, Paperclip } from "lucide-react";
import { noteFolder, noteName, type NoteAttachment, type NoteSummary, type NotesTree as VaultTree } from "@rye/shared";
import { attachmentUrl } from "../../utils/notesApi";

export type NotesSort = "name" | "recent";

interface FolderNode {
  path: string;
  name: string;
  folders: FolderNode[];
  notes: NoteSummary[];
  attachments: NoteAttachment[];
}

const byName = (a: string, b: string) => a.localeCompare(b, undefined, { numeric: true, sensitivity: "base" });
const baseName = (path: string) => path.slice(path.lastIndexOf("/") + 1);

/** The vault's flat lists as nested folders, each sorted: folders by name, notes by name or newest first. */
function nest(tree: VaultTree, sort: NotesSort): FolderNode {
  const root: FolderNode = { path: "", name: "", folders: [], notes: [], attachments: [] };
  const folders = new Map<string, FolderNode>([["", root]]);
  const folder = (path: string): FolderNode => {
    const known = folders.get(path);
    if (known) return known;
    const node: FolderNode = { path, name: baseName(path), folders: [], notes: [], attachments: [] };
    folders.set(path, node);
    folder(noteFolder(path)).folders.push(node);
    return node;
  };
  for (const path of tree.folders) folder(path);
  for (const note of tree.notes) folder(noteFolder(note.path)).notes.push(note);
  for (const file of tree.attachments) folder(noteFolder(file.path)).attachments.push(file);
  for (const node of folders.values()) {
    node.folders.sort((a, b) => byName(a.name, b.name));
    node.notes.sort(sort === "recent" ? (a, b) => b.mtime - a.mtime : (a, b) => byName(noteName(a.path), noteName(b.path)));
    node.attachments.sort((a, b) => byName(baseName(a.path), baseName(b.path)));
  }
  return root;
}

function when(ms: number): string {
  const date = new Date(ms);
  const days = Math.floor((Date.now() - ms) / 86_400_000);
  if (days < 1) return date.toLocaleTimeString(undefined, { hour: "numeric", minute: "2-digit" });
  if (days < 7) return date.toLocaleDateString(undefined, { weekday: "short" });
  return date.toLocaleDateString(undefined, { month: "short", day: "numeric", ...(days > 300 ? { year: "numeric" } : {}) });
}

interface Props {
  tree: VaultTree;
  activePath: string | null;
  /** What is typed in the filter; with one, matching notes are listed flat. */
  filter: string;
  sort: NotesSort;
  isOpen: (folder: string) => boolean;
  onToggleFolder: (folder: string) => void;
  onOpen: (path: string) => void;
  onNewIn: (folder: string) => void;
  /** Drag a note onto a folder. Left out where there is no dragging (a phone). */
  onMove?: (from: string, toFolder: string) => void;
}

const DRAG_TYPE = "application/x-rye-note";

/**
 * The vault as a tree: folders that open and close, the notes in them by file name (as Obsidian
 * shows them; a note's title is in its tooltip), and other files muted. The same component is the
 * left pane on a wide screen and the Notes list on a phone.
 */
export default function NotesTree({ tree, activePath, filter, sort, isOpen, onToggleFolder, onOpen, onNewIn, onMove }: Props) {
  const root = useMemo(() => nest(tree, sort), [tree, sort]);
  const [dropFolder, setDropFolder] = useState<string | null>(null);
  const terms = filter.toLowerCase().split(/\s+/).filter(Boolean);

  const dropProps = (folder: string) =>
    onMove
      ? {
          onDragOver: (event: React.DragEvent) => {
            if (!event.dataTransfer.types.includes(DRAG_TYPE)) return;
            event.preventDefault();
            event.stopPropagation();
            event.dataTransfer.dropEffect = "move";
            setDropFolder(folder);
          },
          onDragLeave: (event: React.DragEvent) => {
            if (!event.currentTarget.contains(event.relatedTarget as Node | null)) setDropFolder((current) => (current === folder ? null : current));
          },
          onDrop: (event: React.DragEvent) => {
            const from = event.dataTransfer.getData(DRAG_TYPE);
            setDropFolder(null);
            if (!from) return;
            event.preventDefault();
            event.stopPropagation();
            if (noteFolder(from) !== folder) onMove(from, folder);
          },
        }
      : {};

  const noteRow = (note: NoteSummary, depth: number, meta?: string) => {
    const name = noteName(note.path);
    return (
      <li key={note.path}>
        <button
          type="button"
          className={`notes-row notes-row--note${note.path === activePath ? " active" : ""}`}
          style={{ "--depth": depth } as React.CSSProperties}
          onClick={() => onOpen(note.path)}
          aria-current={note.path === activePath ? "page" : undefined}
          title={note.title !== name ? `${note.title} (${note.path})` : note.path}
          draggable={!!onMove}
          onDragStart={(event) => {
            event.dataTransfer.setData(DRAG_TYPE, note.path);
            event.dataTransfer.effectAllowed = "move";
          }}
        >
          <span className="notes-row-name">{name}</span>
          {meta !== undefined ? <span className="notes-row-meta">{meta}</span> : sort === "recent" && <span className="notes-row-meta">{when(note.mtime)}</span>}
        </button>
      </li>
    );
  };

  if (terms.length > 0) {
    const matches = tree.notes
      .filter((note) => {
        const haystack = `${note.path}\n${note.title}\n${(note.aliases ?? []).join("\n")}`.toLowerCase();
        return terms.every((term) => haystack.includes(term));
      })
      .sort((a, b) => b.mtime - a.mtime);
    if (matches.length === 0) return <p className="notes-tree-empty">No notes match “{filter.trim()}”.</p>;
    return <ul className="notes-tree notes-tree--flat">{matches.map((note) => noteRow(note, 0, noteFolder(note.path) || undefined))}</ul>;
  }

  const folderRows = (node: FolderNode, depth: number): React.ReactNode => (
    <>
      {node.folders.map((folder) => {
        const open = isOpen(folder.path);
        return (
          <li key={folder.path} className={dropFolder === folder.path ? "notes-drop" : undefined} {...dropProps(folder.path)}>
            <div className="notes-row-wrap">
              <button
                type="button"
                className="notes-row notes-row--folder"
                style={{ "--depth": depth } as React.CSSProperties}
                onClick={() => onToggleFolder(folder.path)}
                aria-expanded={open}
              >
                <ChevronRight size={14} className={`notes-row-chevron${open ? " is-open" : ""}`} aria-hidden="true" />
                <span className="notes-row-name">{folder.name}</span>
              </button>
              <button type="button" className="notes-row-add" onClick={() => onNewIn(folder.path)} aria-label={`New note in ${folder.name}`} title={`New note in ${folder.name}`}>
                <FilePlus2 size={14} aria-hidden="true" />
              </button>
            </div>
            {open && <ul>{folderRows(folder, depth + 1)}</ul>}
          </li>
        );
      })}
      {node.notes.map((note) => noteRow(note, depth))}
      {node.attachments.map((file) => {
        const name = baseName(file.path);
        const Icon = /\.(png|jpe?g|gif|webp|avif|svg|bmp)$/i.test(name) ? FileImage : Paperclip;
        return (
          <li key={file.path}>
            <a className="notes-row notes-row--file" style={{ "--depth": depth } as React.CSSProperties} href={attachmentUrl(file.path)} target="_blank" rel="noreferrer" title={file.path}>
              <Icon size={13} aria-hidden="true" />
              <span className="notes-row-name">{name}</span>
            </a>
          </li>
        );
      })}
    </>
  );

  return (
    <ul className={`notes-tree${dropFolder === "" ? " notes-drop" : ""}`} {...dropProps("")}>
      {folderRows(root, 0)}
    </ul>
  );
}
