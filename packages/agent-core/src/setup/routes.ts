/**
 * `/setup/` (docs/design/onboarding.md §4, §5), mounted with a trailing slash:
 *
 *   GET  /setup/                       the checks, first_run, recommendations, downloads (SetupOverview) + kits
 *   GET  /setup/state                  {first_run, state}: cheap, no Ollama or database (the page-load redirect)
 *   PUT  /setup/state                  {action: start | finish | dismiss | skip | unskip | complete, step?, as?}
 *   POST /setup/pull                   {model}: start (or join) a download
 *   GET  /setup/pull                   every download
 *   GET  /setup/pull/:model/events     SSE: the job now and on every change, until it ends
 *   POST /setup/pull/:model/cancel
 *   POST /setup/actions/start-ollama   opens the Ollama app (a Mac, the app there, Ollama on this computer)
 *   POST /setup/actions/use-copilot    lists Copilot among the providers
 *   POST /setup/actions/use-claude     turns the Claude harness on
 *   POST /setup/actions/use-model      {model, as: chat | decision}: use a downloaded model
 *   GET  /setup/kits?role=             the starter kits offered for a role (the page's pick, before it is saved)
 *   POST /setup/kits                   {ids}: apply starter kits (never twice)
 *
 * Every write is JSON from a local origin (`refuseForeignWrite`): a pull downloads gigabytes and start-ollama runs a
 * program. Nothing is written by looking: GET routes never write.
 */

import { Hono } from "hono";
import { stream as honoStream } from "hono/streaming";
import { SETUP_STEPS, isOllamaModelName, type PullJob, type SetupState, type SetupStepId } from "@rye/shared";
import { refuseForeignWrite } from "../code/routes.js";
import type { ModelOverrides } from "../config.js";
import { pullableModels, type SetupService } from "./checks.js";
import { applyKit, KIT_IDS, kitsFor, type KitDeps } from "./kits.js";
import { isLocalOllama, probeOllama } from "./ollama.js";
import type { PullManager } from "./pull.js";

export interface SetupRouteDeps {
  service: SetupService;
  pulls: PullManager;
  /** Runs a program with fixed arguments, no shell. Tests inject it: nothing real is ever started from a test. */
  execFile: (file: string, args: string[]) => Promise<{ ok: boolean; output: string }>;
  sleep?: (ms: number) => Promise<void>;
  readOverrides: () => ModelOverrides;
  writeOverrides: (next: ModelOverrides) => void;
  /** The user's role (for the kits offered). */
  role: () => string;
  /** Absent: kits are refused (tests that don't need them). */
  kits?: () => KitDeps;
  now?: () => number;
}

const START_WAIT_MS = 20_000;
const START_POLL_MS = 500;

export function setupRoutes(deps: SetupRouteDeps): Hono {
  const r = new Hono();
  const svc = deps.service;
  const now = deps.now ?? Date.now;
  const sleep = deps.sleep ?? ((ms: number) => new Promise<void>((res) => setTimeout(res, ms)));

  r.get("/", async (c) => {
    const overview = await svc.overview();
    return c.json({ ...overview, kits: kitsFor(deps.role(), overview.state) });
  });

  r.get("/state", (c) => {
    const state = svc.deps.state.read();
    return c.json({ first_run: svc.firstRun(state), state });
  });

  r.put("/state", async (c) => {
    const refused = refuseForeignWrite(c);
    if (refused) return refused;
    const body = (await c.req.json().catch(() => null)) as { action?: unknown; step?: unknown; as?: unknown } | null;
    const action = body?.action;
    const step = body?.step as SetupStepId | undefined;
    const needsStep = action === "skip" || action === "unskip" || action === "complete";
    if (needsStep && !(SETUP_STEPS as readonly string[]).includes(String(step))) return c.json({ error: "Unknown step." }, 400);
    const t = now();
    const change = (s: SetupState): SetupState | null => {
      switch (action) {
        case "start": {
          // Remembered so a reload carries on with the checklist; "restored" keeps its form.
          const as = body?.as === "restored" ? "restored" : "new";
          return { ...s, startedAt: s.startedAt ?? t, startedAs: s.startedAs ?? as, dismissedAt: null };
        }
        case "finish":
          return { ...s, finishedAt: s.finishedAt ?? t };
        case "dismiss":
          return { ...s, dismissedAt: t };
        case "skip":
          return { ...s, skipped: [...new Set([...s.skipped, step!])], completed: s.completed.filter((x) => x !== step) };
        case "unskip":
          return { ...s, skipped: s.skipped.filter((x) => x !== step) };
        case "complete":
          return { ...s, completed: [...new Set([...s.completed, step!])], skipped: s.skipped.filter((x) => x !== step) };
        default:
          return null;
      }
    };
    const current = svc.deps.state.read();
    const next = change(current);
    if (!next) return c.json({ error: "Unknown action." }, 400);
    const state = svc.deps.state.update(() => next);
    return c.json({ first_run: svc.firstRun(state), state });
  });

  // --- Downloads -----------------------------------------------------------

  r.get("/pull", (c) => c.json({ pulls: deps.pulls.list() }));

  r.post("/pull", async (c) => {
    const refused = refuseForeignWrite(c);
    if (refused) return refused;
    const body = (await c.req.json().catch(() => null)) as { model?: unknown } | null;
    const model = body?.model;
    if (!isOllamaModelName(model)) return c.json({ error: "That isn't a model name." }, 400);
    const s = svc.deps.settings();
    if (!pullableModels(s).includes(model)) return c.json({ error: `Setup only downloads the models it recommends; ${model} isn't one.` }, 400);
    return c.json({ job: deps.pulls.start(model) });
  });

  r.post("/pull/:model/cancel", (c) => {
    const refused = refuseForeignWrite(c);
    if (refused) return refused;
    const model = decodeURIComponent(c.req.param("model"));
    const job = deps.pulls.cancel(model);
    return job ? c.json({ job }) : c.json({ error: "No such download.", code: "not_found" }, 404);
  });

  r.get("/pull/:model/events", (c) => {
    const model = decodeURIComponent(c.req.param("model"));
    if (!deps.pulls.get(model)) return c.json({ error: "No such download.", code: "not_found" }, 404);
    c.header("Content-Type", "text/event-stream");
    c.header("Cache-Control", "no-cache");
    c.header("X-Accel-Buffering", "no");
    return honoStream(c, async (stream) => {
      const queue: PullJob[] = [];
      let wake: (() => void) | null = null;
      let open = true;
      const stop = () => {
        open = false;
        wake?.();
      };
      const unsubscribe = deps.pulls.subscribe(model, (job) => {
        queue.push(job);
        wake?.();
      });
      stream.onAbort(stop);
      const heartbeat = setInterval(() => void stream.write(": ping\n\n").catch(stop), 15_000);
      try {
        while (open) {
          while (queue.length > 0 && open) {
            const job = queue.shift()!;
            await stream.write(`data: ${JSON.stringify(job)}\n\n`);
            if (job.endedAt) open = false;
          }
          if (!open) break;
          await new Promise<void>((resolve) => {
            wake = resolve;
          });
          wake = null;
        }
      } catch {
        // The page went away mid-write; the download goes on.
      } finally {
        clearInterval(heartbeat);
        unsubscribe();
      }
    });
  });

  // --- Actions -------------------------------------------------------------

  r.post("/actions/start-ollama", async (c) => {
    const refused = refuseForeignWrite(c);
    if (refused) return refused;
    const d = svc.deps;
    const s = d.settings();
    if (!isLocalOllama(s.ollama.base_url)) return c.json({ error: `Ollama at ${s.ollama.base_url} is on another computer. Rye can't start it from here.` }, 400);
    if (d.platform !== "darwin") return c.json({ error: "Rye can start Ollama only on a Mac. Run `ollama serve` instead." }, 400);
    const app = d.ollamaApp();
    if (!app) return c.json({ error: "The Ollama app isn't in Applications." }, 400);
    const before = await probeOllama(s.ollama.base_url, d.fetch, 1000);
    if (before.reachable) return c.json({ started: true, version: before.version });
    const run = await deps.execFile("open", ["-a", app]);
    if (!run.ok) return c.json({ started: false, error: "Ollama didn't open.", details: run.output }, 502);
    const deadline = now() + START_WAIT_MS;
    while (now() < deadline) {
      await sleep(START_POLL_MS);
      const probe = await probeOllama(s.ollama.base_url, d.fetch, 1000);
      if (probe.reachable) return c.json({ started: true, version: probe.version });
    }
    return c.json({ started: false, error: "Ollama didn't start within 20 seconds. Open it from Applications, then Check again.", details: run.output }, 504);
  });

  /** Changes the app's model settings (model-settings.json): only the keys named, the rest kept. */
  const setOverrides = (change: (o: ModelOverrides) => ModelOverrides) => deps.writeOverrides(change(deps.readOverrides()));

  r.post("/actions/use-copilot", (c) => {
    const refused = refuseForeignWrite(c);
    if (refused) return refused;
    if (!svc.deps.copilot()) return c.json({ error: "There is no Copilot sign-in on this computer." }, 400);
    const listed = svc.deps.settings().llm_provider;
    setOverrides((o) => ({ ...o, llm_provider: [...new Set([...listed, "copilot" as const])] }));
    return c.json({ ok: true });
  });

  r.post("/actions/use-claude", (c) => {
    const refused = refuseForeignWrite(c);
    if (refused) return refused;
    if (!svc.deps.claude()) return c.json({ error: "Claude Code isn't signed in on this computer." }, 400);
    setOverrides((o) => ({ ...o, harness: "claude" }));
    return c.json({ ok: true });
  });

  r.post("/actions/use-model", async (c) => {
    const refused = refuseForeignWrite(c);
    if (refused) return refused;
    const body = (await c.req.json().catch(() => null)) as { model?: unknown; as?: unknown } | null;
    const model = body?.model;
    if (!isOllamaModelName(model) || !pullableModels(svc.deps.settings()).includes(model)) return c.json({ error: "That isn't a model setup offers." }, 400);
    const s = svc.deps.settings();
    const probe = await probeOllama(s.ollama.base_url, svc.deps.fetch, 2000);
    if (!probe.models.some((m) => m.name.replace(/:latest$/, "") === model.replace(/:latest$/, "") || m.name.split(":")[0] === model)) {
      return c.json({ error: `${model} isn't downloaded yet.` }, 400);
    }
    if (body?.as === "chat") {
      setOverrides((o) => ({ ...o, ollama_model: model, llm_provider: [...new Set([...s.llm_provider, "ollama" as const])] }));
    } else if (body?.as === "decision") {
      setOverrides((o) => ({ ...o, decision: { ...o.decision, provider: "ollama", model } }));
    } else {
      return c.json({ error: "Use it as chat or decision." }, 400);
    }
    return c.json({ ok: true });
  });

  // --- Starter kits ----------------------------------------------------------

  // The kits for a role being picked on the page (before it is saved); without `role`, the saved one's.
  r.get("/kits", (c) => {
    const role = (c.req.query("role") ?? deps.role()).slice(0, 80);
    return c.json({ kits: kitsFor(role, svc.deps.state.read()) });
  });

  r.post("/kits", async (c) => {
    const refused = refuseForeignWrite(c);
    if (refused) return refused;
    if (!deps.kits) return c.json({ error: "Starter kits aren't available." }, 400);
    const body = (await c.req.json().catch(() => null)) as { ids?: unknown } | null;
    const ids = Array.isArray(body?.ids) ? body!.ids.filter((x): x is string => typeof x === "string") : [];
    if (ids.length === 0 || ids.some((id) => !KIT_IDS.includes(id))) return c.json({ error: "Unknown kit." }, 400);
    const state = svc.deps.state.read();
    const kitDeps = deps.kits();
    const results = [];
    for (const id of ids) {
      // Applied once ever, even if what it made was deleted since (deleting a sample is a choice too).
      if (state.kits.includes(id) || (id.startsWith("tasks:") && state.kits.some((k) => k.startsWith("tasks:")))) {
        results.push({ id, added: [], kept: ["already added"] });
        continue;
      }
      try {
        results.push(applyKit(id, kitDeps));
        svc.deps.state.update((s) => ({ ...s, kits: [...new Set([...s.kits, id])] }));
      } catch (err) {
        results.push({ id, added: [], kept: [], error: err instanceof Error ? err.message : String(err) });
      }
    }
    return c.json({ results, state: svc.deps.state.read() });
  });

  r.notFound((c) => c.json({ error: "Not found.", code: "not_found" }, 404));
  return r;
}
