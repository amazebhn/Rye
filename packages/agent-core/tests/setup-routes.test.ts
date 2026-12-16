import { afterEach, describe, expect, test } from "bun:test";
import { mkdtempSync, readdirSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import type { ModelOverrides, Settings } from "../src/config.js";
import { SetupService } from "../src/setup/checks.js";
import { applyKit, kitRole, kitsFor, type KitDeps } from "../src/setup/kits.js";
import { plainPullError, PullManager, PullProgress } from "../src/setup/pull.js";
import { setupRoutes } from "../src/setup/routes.js";
import { SetupStateStore } from "../src/setup/state.js";

// Setup's routes, downloads and kits. Ollama is always a recorded stub (an injected fetch), the process runner is
// injected, nothing touches the real data folder, and nothing is ever started.

const dirs: string[] = [];
afterEach(() => {
  for (const d of dirs.splice(0)) rmSync(d, { recursive: true, force: true });
});
const tempDir = () => {
  const d = mkdtempSync(join(tmpdir(), "rye-setup-routes-"));
  dirs.push(d);
  return d;
};

const LINES = [
  { status: "pulling manifest" },
  { status: "pulling aaa", digest: "sha256:aaa", total: 1000 },
  { status: "pulling aaa", digest: "sha256:aaa", total: 1000, completed: 400 },
  { status: "pulling bbb", digest: "sha256:bbb", total: 3000, completed: 0 },
  { status: "pulling aaa", digest: "sha256:aaa", total: 1000, completed: 1000 },
  { status: "pulling bbb", digest: "sha256:bbb", total: 3000, completed: 3000 },
  { status: "verifying sha256 digest" },
  { status: "writing manifest" },
  { status: "success" },
];
const STREAM = LINES.map((l) => JSON.stringify(l)).join("\n") + "\n";

describe("pull progress", () => {
  test("one total over every layer, the same however the stream is cut", () => {
    const whole = new PullProgress();
    whole.push(STREAM);
    whole.end();
    expect(whole.phase).toBe("done");
    expect(whole.total).toBe(4000);
    expect(whole.completed).toBe(4000);
    for (let cut = 1; cut < STREAM.length; cut++) {
      const p = new PullProgress();
      p.push(STREAM.slice(0, cut));
      p.push(STREAM.slice(cut));
      p.end();
      expect([p.phase, p.total, p.completed]).toEqual(["done", 4000, 4000]);
    }
  });
  test("every byte on its own", () => {
    const p = new PullProgress();
    for (const ch of STREAM) p.push(ch);
    p.end();
    expect([p.phase, p.total, p.completed]).toEqual(["done", 4000, 4000]);
  });
  test("halfway, and an error in words", () => {
    const p = new PullProgress();
    p.push(LINES.slice(0, 4).map((l) => JSON.stringify(l)).join("\n") + "\n");
    expect(p.phase).toBe("downloading");
    expect([p.total, p.completed]).toEqual([4000, 400]);
    p.push('{"error":"pull model manifest: file does not exist"}\n');
    expect(p.phase).toBe("failed");
    expect(plainPullError(p.error!, "ornith-1.5:9b")).toBe("Ollama's library has no model called ornith-1.5:9b. Its name may have changed.");
    expect(plainPullError("write: no space left on device", "x")).toContain("disk space");
  });
});

/** A stub /api/pull: streams the recorded lines, optionally holding until released (to test cancel and the queue). */
function pullFetch(opts: { hold?: Promise<void>; error?: string; started?: string[] } = {}): typeof fetch {
  return (async (input: RequestInfo | URL, init?: RequestInit) => {
    const url = String(input);
    if (url.endsWith("/api/pull")) {
      const { model } = JSON.parse(String(init?.body));
      opts.started?.push(model);
      if (opts.error) return Response.json({ error: opts.error }, { status: 500 });
      const signal = init?.signal;
      const body = new ReadableStream<Uint8Array>({
        async start(controller) {
          const enc = new TextEncoder();
          controller.enqueue(enc.encode(STREAM.split("\n").slice(0, 3).join("\n") + "\n"));
          if (opts.hold) {
            await Promise.race([opts.hold, new Promise((_, reject) => signal?.addEventListener("abort", () => reject(new Error("aborted"))))]).catch(() => {});
            if (signal?.aborted) {
              controller.error(new DOMException("aborted", "AbortError"));
              return;
            }
          }
          controller.enqueue(enc.encode(STREAM.split("\n").slice(3).join("\n")));
          controller.close();
        },
      });
      return new Response(body);
    }
    if (url.endsWith("/api/version")) return Response.json({ version: "0.40.4" });
    if (url.endsWith("/api/tags")) return Response.json({ models: [{ name: "ornith-1.5:9b", size: 6.6e9 }, { name: "clef-flash:9b", size: 2e9 }] });
    if (url.endsWith("/api/show")) return Response.json({ capabilities: ["completion"] });
    return new Response("", { status: 404 });
  }) as typeof fetch;
}

describe("downloads", () => {
  test("a pull runs to done, and onDone drops the model caches", async () => {
    const done: string[] = [];
    const pm = new PullManager({ baseUrl: () => "http://localhost:11434", fetch: pullFetch(), onDone: (m) => done.push(m) });
    const seen: string[] = [];
    pm.start("nomic-embed-text");
    pm.subscribe("nomic-embed-text", (j) => seen.push(j.phase));
    await pm.idle();
    expect(pm.get("nomic-embed-text")).toMatchObject({ phase: "done", total: 4000, completed: 4000 });
    expect(done).toEqual(["nomic-embed-text"]);
    expect(seen.at(-1)).toBe("done");
  });
  test("two at once, the third waits; cancel stops one and the next starts", async () => {
    let release!: () => void;
    const hold = new Promise<void>((r) => (release = r));
    const started: string[] = [];
    const pm = new PullManager({ baseUrl: () => "http://localhost:11434", fetch: pullFetch({ hold, started }) });
    pm.start("a");
    pm.start("b");
    pm.start("c");
    // Starting the same model again joins its job.
    expect(pm.start("a").startedAt).toBe(pm.get("a")!.startedAt);
    await new Promise((r) => setTimeout(r, 20));
    expect(started).toEqual(["a", "b"]);
    expect(pm.get("c")!.phase).toBe("queued");
    expect(pm.cancel("a")!.phase).toBe("cancelled");
    await new Promise((r) => setTimeout(r, 20));
    expect(started).toEqual(["a", "b", "c"]);
    release();
    await pm.idle();
    expect(["a", "b", "c"].map((m) => pm.get(m)!.phase)).toEqual(["cancelled", "done", "done"]);
  });
  test("an error from Ollama ends the job in words", async () => {
    const pm = new PullManager({ baseUrl: () => "http://localhost:11434", fetch: pullFetch({ error: "pull model manifest: file does not exist" }) });
    pm.start("ornith-1.5:9b");
    await pm.idle();
    expect(pm.get("ornith-1.5:9b")).toMatchObject({ phase: "failed", error: "Ollama's library has no model called ornith-1.5:9b. Its name may have changed." });
  });
});

const settings = (over: Partial<{ llm_provider: ("ollama" | "copilot")[]; base: string }> = {}) =>
  ({
    harness: "pi",
    llm_provider: over.llm_provider ?? ["ollama"],
    ollama: { base_url: over.base ?? "http://localhost:11434", model: "llama3.1", embedding_model: "nomic-embed-text" },
    decision: { provider: "off", model: "" },
  }) as unknown as Settings;

function harness(opts: { fetch?: typeof fetch; s?: Settings; copilot?: boolean; claude?: boolean; app?: string | null; platform?: NodeJS.Platform; exec?: (f: string, a: string[]) => Promise<{ ok: boolean; output: string }>; kits?: KitDeps } = {}) {
  const d = tempDir();
  const fetchFn = opts.fetch ?? pullFetch();
  let overrides: ModelOverrides = {};
  const execCalls: [string, string[]][] = [];
  let clock = 1_000;
  const service = new SetupService({
    settings: () => opts.s ?? settings(),
    fetch: fetchFn,
    configFile: join(d, "config.toml"),
    configExists: () => false,
    databases: async () => [],
    totalMemory: () => 32 * 1024 ** 3,
    platform: opts.platform ?? "darwin",
    ollamaApp: () => (opts.app === undefined ? "/Applications/Ollama.app" : opts.app),
    ollamaOnPath: () => false,
    claude: () => (opts.claude ? { via: "claude-code" } : null),
    copilot: () => opts.copilot ?? false,
    state: new SetupStateStore(join(d, "data", "setup-state.json")),
    chatCount: () => 0,
    signals: () => [],
    pulls: new PullManager({ baseUrl: () => "http://localhost:11434", fetch: fetchFn }),
  });
  const app = setupRoutes({
    service,
    pulls: service.deps.pulls,
    execFile: async (f, a) => {
      execCalls.push([f, a]);
      return opts.exec ? opts.exec(f, a) : { ok: true, output: "" };
    },
    sleep: async () => {
      clock += 500;
    },
    now: () => clock,
    readOverrides: () => overrides,
    writeOverrides: (next) => {
      overrides = next;
    },
    role: () => "Data analyst",
    kits: opts.kits ? () => opts.kits! : undefined,
  });
  const call = (method: string, path: string, body?: unknown, headers: Record<string, string> = { "Content-Type": "application/json" }) =>
    app.request(`http://local${path}`, { method, headers, ...(body === undefined ? {} : { body: JSON.stringify(body) }) });
  return { app, call, service, dataDir: join(d, "data"), execCalls, overrides: () => overrides };
}

describe("routes", () => {
  test("looking writes nothing", async () => {
    const h = harness();
    expect((await h.call("GET", "/")).status).toBe(200);
    expect((await h.call("GET", "/state")).status).toBe(200);
    expect(() => readdirSync(h.dataDir)).toThrow();
  });

  test("every write is JSON from a local origin", async () => {
    const h = harness();
    const writes: [string, string, unknown][] = [
      ["PUT", "/state", { action: "finish" }],
      ["POST", "/pull", { model: "nomic-embed-text" }],
      ["POST", "/pull/nomic-embed-text/cancel", {}],
      ["POST", "/actions/start-ollama", {}],
      ["POST", "/actions/use-copilot", {}],
      ["POST", "/actions/use-claude", {}],
      ["POST", "/actions/use-model", { model: "clef-flash", as: "decision" }],
      ["POST", "/kits", { ids: ["notes"] }],
    ];
    for (const [method, path, body] of writes) {
      expect((await h.call(method, path, body, { "Content-Type": "application/json", Origin: "https://evil.example" })).status).toBe(403);
      expect((await h.call(method, path, body, { "Content-Type": "text/plain" })).status).toBe(415);
    }
    expect(h.execCalls).toEqual([]);
  });

  test("the state: start, skip, finish; first_run follows", async () => {
    const h = harness();
    let res = await (await h.call("PUT", "/state", { action: "start" })).json();
    expect(res.first_run).toBe("new");
    expect(res.state.startedAt).toBe(1_000);
    res = await (await h.call("PUT", "/state", { action: "skip", step: "ollama" })).json();
    expect(res.state.skipped).toEqual(["ollama"]);
    expect((await h.call("PUT", "/state", { action: "skip", step: "nope" })).status).toBe(400);
    expect((await h.call("PUT", "/state", { action: "explode" })).status).toBe(400);
    res = await (await h.call("PUT", "/state", { action: "finish" })).json();
    expect(res.first_run).toBe(false);
  });

  test("a pull takes only a model setup recommends, by a valid name", async () => {
    const h = harness();
    expect((await h.call("POST", "/pull", { model: "--insecure" })).status).toBe(400);
    expect((await h.call("POST", "/pull", { model: "../../etc" })).status).toBe(400);
    expect((await h.call("POST", "/pull", { model: "some-other-model" })).status).toBe(400);
    const ok = await h.call("POST", "/pull", { model: "nomic-embed-text" });
    expect(ok.status).toBe(200);
    await h.service.deps.pulls.idle();
    const list = await (await h.call("GET", "/pull")).json();
    expect(list.pulls[0]).toMatchObject({ model: "nomic-embed-text", phase: "done" });
  });

  test("the events stream sends the job until it ends", async () => {
    const h = harness();
    await h.call("POST", "/pull", { model: "nomic-embed-text" });
    const res = await h.call("GET", "/pull/nomic-embed-text/events");
    const text = await res.text();
    const frames = text.split("\n\n").filter((f) => f.startsWith("data: ")).map((f) => JSON.parse(f.slice(6)));
    expect(frames.at(-1).phase).toBe("done");
    expect((await h.call("GET", "/pull/unknown/events")).status).toBe(404);
  });

  test("Start Ollama: `open -a` the app, then waits for it to answer", async () => {
    let up = false;
    const fetchFn = (async (input: RequestInfo | URL) => {
      if (!up) throw new TypeError("fetch failed");
      return String(input).endsWith("/api/version") ? Response.json({ version: "0.40.4" }) : Response.json({ models: [] });
    }) as typeof fetch;
    const h = harness({
      fetch: fetchFn,
      exec: async () => {
        up = true;
        return { ok: true, output: "" };
      },
    });
    const res = await h.call("POST", "/actions/start-ollama", {});
    expect(await res.json()).toEqual({ started: true, version: "0.40.4" });
    expect(h.execCalls).toEqual([["open", ["-a", "/Applications/Ollama.app"]]]);
  });

  test("Start Ollama gives up after 20 s and says so", async () => {
    const down = (async () => {
      throw new TypeError("fetch failed");
    }) as unknown as typeof fetch;
    const h = harness({ fetch: down });
    const res = await h.call("POST", "/actions/start-ollama", {});
    expect(res.status).toBe(504);
    expect((await res.json()).error).toContain("20 seconds");
  });

  test("Start Ollama is refused elsewhere: another computer, not a Mac, no app", async () => {
    for (const opts of [{ s: settings({ base: "http://10.0.0.5:11434" }) }, { platform: "linux" as const }, { app: null }]) {
      const h = harness(opts);
      expect((await h.call("POST", "/actions/start-ollama", {})).status).toBe(400);
      expect(h.execCalls).toEqual([]);
    }
  });

  test("Use it changes only the keys it names", async () => {
    const h = harness({ copilot: true, claude: true });
    expect((await h.call("POST", "/actions/use-copilot", {})).status).toBe(200);
    expect(h.overrides()).toEqual({ llm_provider: ["ollama", "copilot"] });
    expect((await h.call("POST", "/actions/use-claude", {})).status).toBe(200);
    expect(h.overrides()).toEqual({ llm_provider: ["ollama", "copilot"], harness: "claude" });
    expect((await h.call("POST", "/actions/use-model", { model: "clef-flash", as: "decision" })).status).toBe(200);
    expect(h.overrides().decision).toEqual({ provider: "ollama", model: "clef-flash" });
    expect((await h.call("POST", "/actions/use-model", { model: "ornith-1.5:9b", as: "chat" })).status).toBe(200);
    expect(h.overrides().ollama_model).toBe("ornith-1.5:9b");
    // Not downloaded: refused.
    expect((await h.call("POST", "/actions/use-model", { model: "qwen3.8:27b", as: "chat" })).status).toBe(400);
  });

  test("Use it without a sign-in is refused", async () => {
    const h = harness();
    expect((await h.call("POST", "/actions/use-copilot", {})).status).toBe(400);
    expect((await h.call("POST", "/actions/use-claude", {})).status).toBe(400);
    expect(h.overrides()).toEqual({});
  });
});

describe("starter kits", () => {
  function fakes() {
    const tasks: { title: string; labels: string[]; assignee: string; actor: string; number: number }[] = [];
    const agents = new Map<string, { slug: string; name: string }>();
    const notes: string[] = [];
    const folders: string[] = [];
    const deps: KitDeps = {
      tasks: {
        list: ({ label }) => ({ tasks: tasks.filter((t) => !label || t.labels.includes(label)) }),
        create: (input, actor) => {
          const i = input as { title: string; labels: string[]; assignee: string };
          const t = { ...i, actor, number: tasks.length + 1 };
          tasks.push(t);
          return t;
        },
      },
      agents: {
        getBySlug: (slug) => agents.get(slug) ?? null,
        create: (a) => {
          agents.set(a.slug, { slug: a.slug, name: a.name });
          return { slug: a.slug, name: a.name };
        },
      },
      notes: {
        tree: () => ({ notes: notes.map((path) => ({ path })), folders }),
        create: (path) => void notes.push(path),
        createFolder: (path) => void folders.push(path),
      },
    };
    return { deps, tasks, agents, notes, folders };
  }

  test("roles and offers", () => {
    expect(kitRole("Data analyst")).toBe("analyst");
    expect(kitRole("Software engineer")).toBe("engineer");
    expect(kitRole("Gardener")).toBe("general");
    expect(kitsFor("Data analyst", { kits: [] }).map((k) => k.id)).toEqual(["tasks:analyst", "notes", "agent:checker"]);
    expect(kitsFor("Gardener", { kits: ["notes"] }).map((k) => [k.id, k.applied])).toEqual([["tasks:general", false], ["notes", true]]);
    // One set of example tasks per install, whichever role's.
    expect(kitsFor("Data analyst", { kits: ["tasks:general"] })[0]).toMatchObject({ id: "tasks:analyst", applied: true });
  });

  test("tasks are made by `setup` (so no run starts), labelled #starter, and never twice", () => {
    const f = fakes();
    const first = applyKit("tasks:analyst", f.deps);
    expect(first.added).toHaveLength(3);
    expect(f.tasks.every((t) => t.actor === "setup" && t.labels.includes("starter"))).toBe(true);
    expect(f.tasks[0].assignee).toBe("rye");
    const again = applyKit("tasks:analyst", f.deps);
    expect(again.added).toEqual([]);
    expect(again.kept).toHaveLength(3);
    expect(f.tasks).toHaveLength(3);
  });

  test("an agent with the tag already there is kept", () => {
    const f = fakes();
    f.agents.set("checker", { slug: "checker", name: "Mine" });
    expect(applyKit("agent:checker", f.deps)).toEqual({ id: "agent:checker", added: [], kept: ["@checker"] });
    expect(f.agents.get("checker")!.name).toBe("Mine");
  });

  test("notes go in a folder of their own when the vault has notes", () => {
    const empty = fakes();
    applyKit("notes", empty.deps);
    expect(empty.notes).toContain("Welcome to notes.md");
    expect(empty.folders).toEqual(["Inbox", "Projects"]);
    const vault = fakes();
    vault.notes.push("My own.md");
    applyKit("notes", vault.deps);
    expect(vault.notes.filter((n) => n !== "My own.md").every((n) => n.startsWith("Rye starter/"))).toBe(true);
  });

  test("through the route: applied once, remembered in the state", async () => {
    const f = fakes();
    const h = harness({ kits: f.deps });
    const res = await (await h.call("POST", "/kits", { ids: ["tasks:analyst", "agent:checker"] })).json();
    expect(res.state.kits).toEqual(["tasks:analyst", "agent:checker"]);
    await h.call("POST", "/kits", { ids: ["tasks:analyst"] });
    await h.call("POST", "/kits", { ids: ["tasks:general"] });
    expect(f.tasks).toHaveLength(3);
    // The page asks for the role being picked, before it is saved.
    const offered = await (await h.call("GET", "/kits?role=Software%20engineer")).json();
    expect(offered.kits.map((k: { id: string }) => k.id)).toEqual(["tasks:engineer", "notes", "agent:reviewer"]);
    expect((await h.call("POST", "/kits", { ids: ["rm -rf"] })).status).toBe(400);
  });
});
