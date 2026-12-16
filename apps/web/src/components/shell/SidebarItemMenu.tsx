import React from "react";
import { Check, Folder, FolderMinus, FolderPlus, MoreVertical, Pencil, Share2, Trash2 } from "lucide-react";
import CodeMenu from "../code/CodeMenu";
import SubmenuRow from "../shared/SubmenuRow";
import type { ChatFolder } from "../../utils/types";

/**
 * A chat row's and a board row's ⋯ menu in the sidebar (one menu for both, 2026-12-16; the user: a board's row
 * "should probs have the same options as a chat. including folders"): Share, Rename, Move to folder ▸ (each folder,
 * New folder…, Remove from folder), Delete. The app's menu (CodeMenu, portalled), opened from the ⋯, at the pointer on
 * a right-click, or under the row (`openAt`). What each row does with them is the caller's.
 */
export default function SidebarItemMenu({
  label,
  openAt,
  onOpenChange,
  folders,
  currentFolderId,
  onShare,
  onRename,
  onMove,
  onNewFolder,
  onDelete,
}: {
  label: string;
  openAt: { x: number; y: number; token: number } | null;
  onOpenChange: (open: boolean) => void;
  folders: readonly ChatFolder[];
  currentFolderId: string | undefined;
  onShare: () => void;
  onRename: () => void;
  onMove: (folderId: string | null) => void;
  onNewFolder: () => void;
  onDelete: () => void;
}) {
  return (
    <CodeMenu
      label={label}
      title="Options"
      triggerClassName="icon-btn sidebar-menu-btn"
      menuClassName="sidebar-item-menu-pop"
      openAt={openAt}
      onOpenChange={onOpenChange}
      trigger={<MoreVertical size={14} />}
    >
      {(close) => {
        const run = (action: () => void) => () => {
          close();
          action();
        };
        return (
          <>
            <button type="button" role="menuitem" className="sidebar-dropdown-item" onClick={run(onShare)}>
              <Share2 size={17} />
              <span>Share</span>
            </button>
            <button type="button" role="menuitem" className="sidebar-dropdown-item" onClick={run(onRename)}>
              <Pencil size={17} />
              <span>Rename</span>
            </button>
            <SubmenuRow icon={<Folder size={17} />} label="Move to folder" menuLabel="Move to folder" subClassName="sidebar-submenu">
              {() => (
                <>
                  {folders.map((folder) => (
                    <button
                      key={folder.id}
                      type="button"
                      className="sidebar-dropdown-item"
                      role="menuitemradio"
                      aria-checked={folder.id === currentFolderId}
                      disabled={folder.id === currentFolderId}
                      onClick={run(() => onMove(folder.id))}
                    >
                      {folder.id === currentFolderId ? <Check size={17} /> : <Folder size={17} />}
                      <span className="sidebar-dropdown-label">{folder.name}</span>
                    </button>
                  ))}
                  {folders.length > 0 && <div className="sidebar-dropdown-separator" role="separator" />}
                  <button type="button" className="sidebar-dropdown-item" role="menuitem" onClick={run(onNewFolder)}>
                    <FolderPlus size={17} />
                    <span>New folder…</span>
                  </button>
                  {currentFolderId && (
                    <button type="button" className="sidebar-dropdown-item" role="menuitem" onClick={run(() => onMove(null))}>
                      <FolderMinus size={17} />
                      <span>Remove from folder</span>
                    </button>
                  )}
                </>
              )}
            </SubmenuRow>
            <button type="button" role="menuitem" className="sidebar-dropdown-item danger" onClick={run(onDelete)}>
              <Trash2 size={17} />
              <span>Delete</span>
            </button>
          </>
        );
      }}
    </CodeMenu>
  );
}
