/**
 * Addresses for the app's pages besides chats (which are /c/<id>), so a page
 * can be linked to, reloaded, and reached with Back/Forward.
 *
 *   /settings                 Settings → General
 *   /settings/<page>          a Settings page (models, search, agents, skills, tools, mcp, privacy, code, usage, integrations, profile, advanced)
 *   /settings/tools/<tool>    the Tools page, scrolled to and highlighting one tool
 *   /sops/<id>                one SOP
 *   /sops, /memory, /agents   the other sidebar pages
 *   /tasks                    Tasks
 *   /tasks/<id>               the Tasks page with one task open in its side sheet
 *   /boards/<id>              one board, with its docked chat (boards are rows of the sidebar's chat list)
 *   /boards                   moved: there is no list page; goes Home (MOVED_PATHS)
 *   /notes                    Notes (the vault's tree; the last note open, on a wide screen)
 *   /notes/<path>             one note: its path in the vault without ".md" (/notes/Ideas/Returns)
 *   /analytics                moved: replaced by /settings/usage (MOVED_PATHS)
 *
 * App.tsx reads the address on load and on popstate and shows the matching page.
 * Anything that links to a page uses these helpers and `openAppPath`.
 *
 * Some of these share a start with an API route (/sop, /memory, /agents, /notes, /tasks). The dev server tells a
 * page load from an API call (see the proxy in vite.config.ts); anything that serves the built app
 * must do the same and answer a page load of these exact paths (and of anything under /notes/) with
 * index.html.
 */

// In the order of Settings' side list (ALL_PAGES in SettingsPanel.tsx). "code" (Settings → Code) is listed only while
// the server has code sessions (utils/codeApi.ts).
export const SETTINGS_PAGES = ["general", "models", "search", "agents", "skills", "tools", "mcp", "privacy", "bites", "code", "usage", "integrations", "profile", "advanced", "setup"] as const;
export type SettingsPageKey = (typeof SETTINGS_PAGES)[number];

export function settingsPath(page: SettingsPageKey = "general", item?: string): string {
  if (page === "general" && !item) return "/settings";
  return `/settings/${page}${item ? `/${encodeURIComponent(item)}` : ""}`;
}

/**
 * The first run and "Run setup again" (components/setup/FirstRun.tsx, docs/design/onboarding.md §5). A page of its
 * own, without the sidebar: main.tsx shows it instead of the app while the address is this. Not an API prefix.
 */
export const WELCOME_PATH = "/welcome";
export const isWelcomePath = (pathname: string) => pathname === WELCOME_PATH || pathname === `${WELCOME_PATH}/`;

export const sopPath = (id: number) => `/sops/${id}`;
export const toolPath = (name: string) => settingsPath("tools", name);

/** The sidebar pages besides Settings, each at an address of its own. */
export const PANEL_PATHS = { sops: "/sops", memory: "/memory", agents: "/agents", tasks: "/tasks" } as const;
/** One board, full panel with its docked chat (docs/design/board.md). There is no list page: boards are sidebar rows. */
export const boardPath = (id: string) => `/boards/${id}`;
export function boardIdFromPath(pathname: string): string | null {
  const m = /^\/boards\/(b[0-9a-f]{12})\/?$/.exec(pathname);
  return m ? m[1] : null;
}
/** One task, open in the Tasks page's side sheet (the page reads the id from the address: `taskIdFromPath`). */
export const taskPath = (id: number) => `${PANEL_PATHS.tasks}/${id}`;
export function taskIdFromPath(pathname: string): number | null {
  const m = /^\/tasks\/(\d+)\/?$/.exec(pathname);
  return m ? Number(m[1]) : null;
}
export type PanelKey = keyof typeof PANEL_PATHS;
const PANEL_BY_PATH = new Map<string, PanelKey>(Object.entries(PANEL_PATHS).map(([panel, path]) => [path, panel as PanelKey]));

export const NOTES_PATH = "/notes";

/** A note's address: its vault path, each part encoded, without the ".md" every note has. No path: the Notes page. */
export function notePagePath(path?: string | null): string {
  if (!path) return NOTES_PATH;
  return `${NOTES_PATH}/${path.replace(/\.md$/i, "").split("/").map(encodeURIComponent).join("/")}`;
}

/** The vault path an address under /notes/ names, or null for one that can't be a note. */
function notePathFromAddress(rest: string): string | null {
  try {
    const parts = rest.split("/").map(decodeURIComponent);
    if (parts.some((part) => part === "" || part === "." || part === ".." || part.includes("/"))) return null;
    return `${parts.join("/")}.md`;
  } catch {
    return null;
  }
}

export type AppRoute =
  | { kind: "settings"; page: SettingsPageKey; item?: string }
  | { kind: "sop"; id: number }
  | { kind: "panel"; panel: PanelKey }
  /** `path`: the note open (its vault path, with ".md"), or null for the page itself. */
  | { kind: "notes"; path: string | null }
  | { kind: "board"; id: string }
  | { kind: "other" };

/** What an address points at. Chats (/c/<id>), Home (/) and a blank new chat (/new) are "other" (App.tsx handles them). */
export function parseAppPath(pathname: string): AppRoute {
  const settings = /^\/settings(?:\/([a-z]+)(?:\/([^/]+))?)?\/?$/.exec(pathname);
  if (settings) {
    const page = (settings[1] ?? "general") as SettingsPageKey;
    if (!SETTINGS_PAGES.includes(page)) return { kind: "settings", page: "general" };
    let item: string | undefined;
    try {
      item = settings[2] ? decodeURIComponent(settings[2]) : undefined;
    } catch {
      item = undefined;
    }
    return { kind: "settings", page, ...(item ? { item } : {}) };
  }
  const sop = /^\/sops\/(\d+)\/?$/.exec(pathname);
  if (sop) return { kind: "sop", id: Number(sop[1]) };
  // A task's address is the Tasks page: the page itself opens the task the address names.
  if (taskIdFromPath(pathname) !== null) return { kind: "panel", panel: "tasks" };
  const board = boardIdFromPath(pathname);
  if (board) return { kind: "board", id: board };
  const notes = /^\/notes(?:\/(.*?))?\/?$/.exec(pathname);
  if (notes) return { kind: "notes", path: notes[1] ? notePathFromAddress(notes[1]) : null };
  const panel = PANEL_BY_PATH.get(pathname.length > 1 ? pathname.replace(/\/$/, "") : pathname);
  if (panel) return { kind: "panel", panel };
  return { kind: "other" };
}

/** Addresses that moved, and where they live now (old links and bookmarks keep working). */
const MOVED_PATHS: Record<string, string> = {
  "/analytics": settingsPath("usage"),
  // The Boards list page was dropped (2026-12-13; the user: "'All boards' section doesn't need to be a thing").
  "/boards": "/",
};

/** Rewrites the current address in place (no history entry) if it is one that moved. */
export function redirectMovedPath(): void {
  const path = window.location.pathname.length > 1 ? window.location.pathname.replace(/\/$/, "") : window.location.pathname;
  const target = MOVED_PATHS[path];
  if (target) window.history.replaceState(window.history.state, "", target + window.location.search + window.location.hash);
}

/** Go to an in-app address without reloading: App.tsx listens for popstate and shows the page. */
export function openAppPath(path: string): void {
  if (window.location.pathname !== path) window.history.pushState(null, "", path);
  window.dispatchEvent(new PopStateEvent("popstate"));
}
