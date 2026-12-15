import { defineConfig, loadEnv } from "vite";
import react from "@vitejs/plugin-react";
import type { IncomingMessage } from "node:http";
import { voiceRuntime, voiceRuntimeWorker } from "./plugins/voiceRuntime";

// Pages with an address of their own (src/utils/routes.ts) whose path is also an API prefix.
// A page load of one (a reload, a pasted link) gets the app; the app's own fetch calls, which
// are never page loads, still reach the backend.
// Tasks: /tasks, and /tasks/<id> (the page with that task open), which is also the API's address for the task.
// Boards: /boards (the list) and /boards/<id> (one board), also the API's addresses for them.
const PAGE_ON_API_PATH = /^\/(?:memory|agents|tasks(?:\/\d+)?|boards(?:\/b[0-9a-f]{12})?)$/;
// Notes: /notes and every note's own address (/notes/<its path in the vault>) are pages. The API's
// routes under /notes/ are told apart the same way; the one a browser does open as a page, an
// attachment (/notes/attachment?path=…), carries a query, which a note's address never does.
const NOTE_PAGE = /^\/notes(?:\/.*)?$/;
function pageLoad(req: IncomingMessage): string | undefined {
  const [path, query] = (req.url ?? "").split("?");
  const navigating = req.headers["sec-fetch-mode"] === "navigate" || (req.headers.accept ?? "").includes("text/html");
  return navigating && (PAGE_ON_API_PATH.test(path) || (NOTE_PAGE.test(path) && query === undefined)) ? "/index.html" : undefined;
}

export default defineConfig(({ mode }) => {
  const env = loadEnv(mode, process.cwd(), "");

  const host = env.RYE_HOST ?? "127.0.0.1";
  const port = env.RYE_PORT ?? "7337";
  const agentUrl = env.VITE_AGENT_URL ?? `http://${host}:${port}`;

  return {
    // voiceRuntime: voice mode's worklet, models and WebAssembly, served from Rye itself (plugins/voiceRuntime.ts).
    plugins: [react(), voiceRuntime()],
    publicDir: "assets",
    // A second dev server (a throwaway test stack) sets RYE_VITE_CACHE_DIR so it pre-bundles into its own
    // folder: two servers sharing node_modules/.vite rewrite each other's chunks, and the browser then
    // loads a library twice (CodeMirror's twice stopped the notes' live preview, 2026-12-12).
    cacheDir: env.RYE_VITE_CACHE_DIR || "node_modules/.vite",
    // Voice mode's Kokoro worker imports transformers.js, which loads code on demand: workers are ES modules.
    worker: { format: "es", plugins: () => [voiceRuntimeWorker()] },
    // Voice mode's libraries are pre-bundled when the dev server starts, not discovered (and reloaded for) on first use.
    optimizeDeps: { include: ["@ricky0123/vad-web", "kokoro-js", "@huggingface/transformers"] },
    server: {
      port: 8080,
      // Keys are matched as prefixes unless they start with "^" (a regular expression).
      proxy: {
        "/chat": { target: agentUrl, changeOrigin: true, timeout: 60000, proxyTimeout: 60000 },
        "/env": { target: agentUrl, changeOrigin: true },
        // A regular expression, so the SOPs page (/sops, /sops/<id>) isn't sent to the backend.
        "^/sop(?:/|\\?|$)": { target: agentUrl, changeOrigin: true, timeout: 60000, proxyTimeout: 60000 },
        "/skill": { target: agentUrl, changeOrigin: true, timeout: 60000, proxyTimeout: 60000 },
        "/memory": { target: agentUrl, changeOrigin: true, bypass: pageLoad },
        "/knowledge": { target: agentUrl, changeOrigin: true, timeout: 60000, proxyTimeout: 60000 },
        "/agents": { target: agentUrl, changeOrigin: true, bypass: pageLoad },
        "/speech": { target: agentUrl, changeOrigin: true, timeout: 130000, proxyTimeout: 130000 },
        "/usage": { target: agentUrl, changeOrigin: true },
        "/result": { target: agentUrl, changeOrigin: true },
        "/artifact": { target: agentUrl, changeOrigin: true },
        "/link-preview": { target: agentUrl, changeOrigin: true },
        "/health": { target: agentUrl, changeOrigin: true },
        "/status": { target: agentUrl, changeOrigin: true },
        "/models": { target: agentUrl, changeOrigin: true },
        "/mcp": { target: agentUrl, changeOrigin: true },
        "/profile": { target: agentUrl, changeOrigin: true },
        // PII mode: its settings and each chat's switch. No page address starts with /pii.
        "/pii": { target: agentUrl, changeOrigin: true },
        // Bites: definitions and the card's lookups. No page address starts with /bites (the page is /settings/bites).
        "/bites": { target: agentUrl, changeOrigin: true },
        // Setup's checks, downloads and actions. A regular expression: the page is /settings/setup (and the first run
        // /welcome), which this doesn't match. Download progress streams stay open, hence no proxy timeout.
        "^/setup(?:/|\\?|$)": { target: agentUrl, changeOrigin: true },
        // Notes: the page and the API share /notes (pageLoad above). /notes/events stays open while the
        // Notes page is, hence no proxy timeout.
        "/notes": { target: agentUrl, changeOrigin: true, bypass: pageLoad },
        // Tasks: the page and the API share /tasks (pageLoad above). /tasks/events stays open for as long
        // as a tab is (it is how a due reminder reaches the browser), hence no proxy timeout.
        "/tasks": { target: agentUrl, changeOrigin: true, bypass: pageLoad },
        // Boards: the page and the API share /boards (pageLoad above). /boards/<id>/events stays open while the
        // board is on screen, hence no proxy timeout.
        "/boards": { target: agentUrl, changeOrigin: true, bypass: pageLoad },
        // Code sessions. No page address starts with /code (chats of every kind are /c/<id>); a
        // regular expression anyway, so only /code/… and /code itself reach the backend. The event
        // streams stay open for as long as a tab follows a run, hence no proxy timeout.
        "^/code(?:/|\\?|$)": { target: agentUrl, changeOrigin: true },
      },
    },
  };
});
