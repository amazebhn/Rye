/**
 * A link card's preview (boards/link-preview.ts): what a page says about itself, read only for an address the user
 * added, under the safety rules (public hosts only, resolved first, redirects checked, size and time caps, images by
 * their bytes). Every fetch and DNS answer here is injected: nothing reaches the internet.
 */
import { afterEach, describe, expect, test } from "bun:test";
import { mkdtempSync, rmSync } from "node:fs";
import { join } from "node:path";
import { tmpdir } from "node:os";
import { LINK_PREVIEW_SIZES, type BoardLinkPreview } from "@rye/shared";
import {
  PREVIEW_HTML_BYTES,
  PREVIEW_IMAGE_BYTES,
  checkPreviewUrl,
  fetchLinkPreview,
  testLoopbackPort,
  type PreviewDeps,
} from "../src/boards/link-preview.js";
import { BoardsService } from "../src/boards/service.js";

const PNG = new Uint8Array([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a, 1, 2, 3, 4]);

const PAGE = `<!doctype html><html><head>
<title>Fallback &amp; title</title>
<meta property="og:title" content="Quarterly churn &amp; retention">
<meta property="og:description" content="How churn moved in Q3, by region.">
<meta property="og:site_name" content="Example Analytics">
<meta property="og:image" content="/img/card.png">
<link rel="icon" href="/favicon.png">
</head><body>hi</body></html>`;

/** A fake web: address → response; DNS: host → addresses. Records every request and what it carried. */
function web(pages: Record<string, () => Response>, dns: Record<string, string[]> = {}) {
  const requests: Array<{ url: string; init: RequestInit }> = [];
  const deps: PreviewDeps = {
    fetch: async (url, init) => {
      requests.push({ url, init });
      const page = pages[url];
      return page ? page() : new Response("not found", { status: 404 });
    },
    lookup: async (host) => {
      const found = dns[host];
      if (!found) throw new Error("ENOTFOUND");
      return found;
    },
  };
  return { deps, requests };
}

const html = (body: string) => () => new Response(body, { headers: { "content-type": "text/html; charset=utf-8" } });
const png = (bytes: Uint8Array = PNG) => () => new Response(bytes, { headers: { "content-type": "image/png" } });
const redirect = (to: string) => () => new Response(null, { status: 302, headers: { location: to } });

describe("reading a page", () => {
  test("Open Graph title, description, site and image; the image downloaded", async () => {
    const { deps, requests } = web(
      { "https://example.com/report": html(PAGE), "https://example.com/img/card.png": png() },
      { "example.com": ["93.184.216.34"] },
    );
    const got = await fetchLinkPreview("https://example.com/report#section", deps);
    expect(got).not.toBeNull();
    expect(got!.title).toBe("Quarterly churn & retention");
    expect(got!.description).toBe("How churn moved in Q3, by region.");
    expect(got!.site).toBe("Example Analytics");
    expect(got!.host).toBe("example.com");
    expect(got!.image?.kind).toBe("image");
    expect([...got!.image!.bytes]).toEqual([...PNG]);
    // No cookies or credentials, redirects by hand, a generic User-Agent; the fragment isn't sent.
    expect(requests[0].url).toBe("https://example.com/report");
    for (const r of requests) {
      expect(r.init.credentials).toBe("omit");
      expect(r.init.redirect).toBe("manual");
      expect((r.init.headers as Record<string, string>)["User-Agent"]).toBe("Mozilla/5.0 (compatible; RyeLinkPreview/1.0)");
      expect(JSON.stringify(r.init.headers)).not.toMatch(/cookie|authorization/i);
    }
  });

  test("falls back to <title> and the icon", async () => {
    const page = `<html><head><title>Plain page</title><link rel="icon" href="/favicon.png"></head></html>`;
    const { deps } = web({ "https://example.com/": html(page), "https://example.com/favicon.png": png() }, { "example.com": ["93.184.216.34"] });
    const got = await fetchLinkPreview("https://example.com/", deps);
    expect(got?.title).toBe("Plain page");
    expect(got?.image?.kind).toBe("icon");
  });

  test("a picture that isn't a real image, is SVG or too big is left out; the text stays", async () => {
    const big = new Uint8Array(PREVIEW_IMAGE_BYTES + 10);
    big.set(PNG);
    for (const [name, response] of [
      ["fake", () => new Response("<script>", { headers: { "content-type": "image/png" } })],
      ["svg", () => new Response("<svg/>", { headers: { "content-type": "image/svg+xml" } })],
      ["big", png(big)],
    ] as const) {
      const page = `<html><head><meta property="og:title" content="T"><meta property="og:image" content="https://example.com/${name}.png"></head></html>`;
      const { deps } = web({ "https://example.com/": html(page), [`https://example.com/${name}.png`]: response }, { "example.com": ["93.184.216.34"] });
      const got = await fetchLinkPreview("https://example.com/", deps);
      expect(got?.title).toBe("T");
      expect(got?.image).toBeUndefined();
    }
  });

  test("at most 512 KB of HTML is read", async () => {
    const page = `<html><head><title>Start</title>${" ".repeat(PREVIEW_HTML_BYTES)}<meta property="og:title" content="Too far"></head></html>`;
    const { deps } = web({ "https://example.com/": html(page) }, { "example.com": ["93.184.216.34"] });
    const got = await fetchLinkPreview("https://example.com/", deps);
    expect(got?.title).toBe("Start");
  });

  test("not a page, a failure, or nothing to show: null", async () => {
    const { deps } = web(
      {
        "https://example.com/data.json": () => new Response("{}", { headers: { "content-type": "application/json" } }),
        "https://example.com/gone": () => new Response("x", { status: 500, headers: { "content-type": "text/html" } }),
        "https://example.com/empty": html("<html><head></head></html>"),
      },
      { "example.com": ["93.184.216.34"] },
    );
    expect(await fetchLinkPreview("https://example.com/data.json", deps)).toBeNull();
    expect(await fetchLinkPreview("https://example.com/gone", deps)).toBeNull();
    expect(await fetchLinkPreview("https://example.com/missing", deps)).toBeNull();
    expect(await fetchLinkPreview("not a url", deps)).toBeNull();
  });
});

describe("what is refused", () => {
  const dns = {
    "example.com": ["93.184.216.34"],
    "sneaky.example": ["10.0.0.5"],
    "mixed.example": ["93.184.216.34", "127.0.0.1"],
    "v6.example": ["::1"],
  };

  test.each([
    "ftp://example.com/",
    "file:///etc/passwd",
    "https://user:pw@example.com/",
    "https://example.com:8443/",
    "http://localhost/",
    "http://127.0.0.1/",
    "http://10.1.2.3/",
    "http://192.168.1.1/",
    "http://169.254.169.254/latest/meta-data/",
    "http://[::1]/",
    "http://[fd00::1]/",
    "http://printer.local/",
    "http://metadata.google.internal/",
    "http://2130706433/",
    "https://sneaky.example/",
    "https://mixed.example/",
    "https://v6.example/",
    "https://nowhere.example/",
  ])("%s", async (raw) => {
    const { deps, requests } = web({ [raw]: html(PAGE) }, dns);
    await expect(checkPreviewUrl(new URL(raw), deps)).rejects.toThrow();
    expect(await fetchLinkPreview(raw, deps)).toBeNull();
    expect(requests).toEqual([]);
  });

  test("a redirect to a private host is refused before it is followed", async () => {
    const { deps, requests } = web({ "https://example.com/go": redirect("http://169.254.169.254/latest/meta-data/") }, dns);
    expect(await fetchLinkPreview("https://example.com/go", deps)).toBeNull();
    expect(requests.map((r) => r.url)).toEqual(["https://example.com/go"]);
  });

  test("an image on a private host isn't fetched (the text still is)", async () => {
    const page = `<html><head><meta property="og:title" content="T"><meta property="og:image" content="http://10.0.0.9/x.png"></head></html>`;
    const { deps, requests } = web({ "https://example.com/": html(page), "http://10.0.0.9/x.png": png() }, dns);
    const got = await fetchLinkPreview("https://example.com/", deps);
    expect(got?.title).toBe("T");
    expect(got?.image).toBeUndefined();
    expect(requests.map((r) => r.url)).not.toContain("http://10.0.0.9/x.png");
  });

  test("at most 3 redirects", async () => {
    const pages: Record<string, () => Response> = {};
    for (let i = 0; i < 3; i++) pages[`https://example.com/${i}`] = redirect(`https://example.com/${i + 1}`);
    pages["https://example.com/3"] = html(PAGE);
    expect(await fetchLinkPreview("https://example.com/0", web(pages, dns).deps)).not.toBeNull();
    pages["https://example.com/3"] = redirect("https://example.com/4");
    pages["https://example.com/4"] = html(PAGE);
    expect(await fetchLinkPreview("https://example.com/0", web(pages, dns).deps)).toBeNull();
  });

  test("a page that never answers gives up after the timeout", async () => {
    const deps: PreviewDeps = {
      lookup: async () => ["93.184.216.34"],
      timeoutMs: 50,
      fetch: (_url, init) =>
        new Promise((_, reject) => init.signal!.addEventListener("abort", () => reject(new Error("aborted")))),
    };
    expect(await fetchLinkPreview("https://example.com/", deps)).toBeNull();
  });

  test("the test-only loopback port: exactly 127.0.0.1 on that port, and only when the switch is exactly 1", async () => {
    expect(testLoopbackPort({})).toBeNull();
    expect(testLoopbackPort({ RYE_BOARD_PREVIEW_TEST_LOOPBACK: "true", RYE_BOARD_PREVIEW_TEST_PORT: "8471" })).toBeNull();
    expect(testLoopbackPort({ RYE_BOARD_PREVIEW_TEST_LOOPBACK: "1", RYE_BOARD_PREVIEW_TEST_PORT: "8471" })).toBe(8471);
    const deps: PreviewDeps = { loopbackPort: 8471, lookup: async () => [] };
    await checkPreviewUrl(new URL("http://127.0.0.1:8471/page"), deps);
    await expect(checkPreviewUrl(new URL("http://127.0.0.1:7337/"), deps)).rejects.toThrow();
    await expect(checkPreviewUrl(new URL("http://localhost:8471/"), deps)).rejects.toThrow();
  });
});

describe("on a board", () => {
  const cleanup: string[] = [];
  afterEach(() => {
    for (const p of cleanup.splice(0)) rmSync(p, { recursive: true, force: true });
  });

  function setup() {
    const dir = mkdtempSync(join(tmpdir(), "rye-board-preview-"));
    cleanup.push(dir);
    const asked: string[] = [];
    let answer: (p: BoardLinkPreview | null) => void = () => {};
    const service = new BoardsService({
      dbPath: join(dir, "board.db"),
      linkPreview: (url) => {
        asked.push(url);
        return new Promise((resolve) => (answer = resolve));
      },
    });
    const board = service.create({ title: "Links" });
    return { service, board, asked, answer: (p: BoardLinkPreview | null) => answer(p) };
  }
  const PREVIEW: BoardLinkPreview = { host: "example.com", title: "Quarterly churn", description: "Q3", image: "att_0123456789abcdef", imageKind: "image", fetchedAt: 1 };
  const addLink = { op: "add" as const, kind: "link" as const, title: "example.com", data: { link: { type: "url" as const, ref: "https://example.com/report" } } };

  test("an address the user added is read, and its preview kept on the card (no history, undo still works)", async () => {
    const { service, board, asked, answer } = setup();
    const before = service.get(board.id);
    service.apply(board.id, [addLink], { actor: "user" });
    expect(asked).toEqual(["https://example.com/report"]);
    const afterAdd = service.get(board.id);
    const historyAfterAdd = service.history(board.id).length;
    answer(PREVIEW);
    await Bun.sleep(0);
    const card = service.get(board.id).cards[0];
    expect(card.data.link?.preview).toEqual(PREVIEW);
    // It grew from a plain link's size to show the picture.
    expect({ w: card.w, h: card.h }).toEqual(LINK_PREVIEW_SIZES.image);
    expect(service.get(board.id).revision).toBe(afterAdd.revision);
    expect(service.get(board.id).version).toBeGreaterThan(afterAdd.version);
    expect(service.history(board.id).length).toBe(historyAfterAdd);
    // Its picture is kept from the attachments' prune.
    expect(service.referencedAttachmentIds().has("att_0123456789abcdef")).toBe(true);
    // Undoing the add still takes the card away (the preview isn't a change of its own).
    const undone = service.undo(board.id, { actor: "user" });
    expect(undone.restored).toBe(1);
    expect(service.get(board.id).cards.length).toBe(before.cards.length);
  });

  test("an edit that keeps the address keeps its preview; one the client sends is dropped", async () => {
    const { service, board, answer } = setup();
    service.apply(board.id, [{ ...addLink, data: { link: { ...addLink.data.link, preview: { host: "evil", image: "att_ffffffffffffffff", fetchedAt: 0 } } } } as never], { actor: "user" });
    expect(service.get(board.id).cards[0].data.link?.preview).toBeUndefined();
    answer(PREVIEW);
    await Bun.sleep(0);
    service.apply(board.id, [{ op: "update", card: 1, title: "Churn report", data: { link: { type: "url", ref: "https://example.com/report" } } }], { actor: "user" });
    expect(service.get(board.id).cards[0].data.link?.preview?.title).toBe("Quarterly churn");
  });

  test("an agent's address card is never read", () => {
    const { service, board, asked } = setup();
    service.apply(board.id, [addLink], { actor: "rye" });
    expect(asked).toEqual([]);
  });
});
