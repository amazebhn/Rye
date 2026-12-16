/**
 * A link card's preview (2026-12-14; the user: link cards should show the page's Open Graph data). When the user adds
 * an address to a board, the server reads the page's `og:title`, `og:description` and `og:image` (else its `<title>`
 * and icon) and downloads the picture into the attachments store, so the board never loads a third-party image.
 *
 * Only an address the user added is read (an agent's link card never is: a model could otherwise send data to a host
 * of its choosing). Only that address leaves this machine: no chat text, no cookies, no credentials. Rules:
 * - http and https only, on the standard ports; no user name or password in the address;
 * - the host is resolved first, and every address it gives must be public (`isPublicAddress`) and not local
 *   (`isLocalHost`, code/policy.ts): loopback, private, link-local, metadata, `.local` and `.internal` are refused;
 * - at most 3 redirects, each checked the same way; 5 s for everything; at most 512 KB of HTML read;
 * - the picture: image types only (checked by its bytes, never SVG), at most 2 MB (an icon 200 KB);
 * - a generic User-Agent; parsed with the tolerant regex reader in link-preview/preview.ts, never a DOM.
 *
 * Anything that fails gives `null`, and the card stays a plain link. Fetching and resolving are injected for tests;
 * no test reaches the internet. `RYE_BOARD_PREVIEW_TEST_LOOPBACK=1` with `RYE_BOARD_PREVIEW_TEST_PORT` allows exactly
 * 127.0.0.1 on that one port, for a browser check against a stub page (test-only; ignored unless exactly `1`).
 */

import { lookup as dnsLookup } from "node:dns/promises";
import { isIP } from "node:net";
import { isLocalHost } from "../code/policy.js";
import { isPublicAddress, parseLinkPreview } from "../link-preview/preview.js";
import { sniffImage } from "../agents/avatars.js";

export const PREVIEW_MAX_REDIRECTS = 3;
export const PREVIEW_TIMEOUT_MS = 5000;
export const PREVIEW_HTML_BYTES = 512 * 1024;
export const PREVIEW_IMAGE_BYTES = 2 * 1024 * 1024;
export const PREVIEW_ICON_BYTES = 200 * 1024;
const USER_AGENT = "Mozilla/5.0 (compatible; RyeLinkPreview/1.0)";

export interface PreviewDeps {
  fetch?: (url: string, init: RequestInit) => Promise<Response>;
  /** Every address a host name resolves to. */
  lookup?: (host: string) => Promise<string[]>;
  /** Test-only: 127.0.0.1 on this port is allowed (`testLoopbackPort`). */
  loopbackPort?: number | null;
  timeoutMs?: number;
}

/** What was read: the text, and the picture's bytes (stored by the caller). */
export interface FetchedPreview {
  host: string;
  title?: string;
  description?: string;
  site?: string;
  image?: { bytes: Uint8Array; name: string; kind: "image" | "icon" };
}

export class PreviewRefused extends Error {}

/** The test-only loopback port, when `RYE_BOARD_PREVIEW_TEST_LOOPBACK` is exactly "1". */
export function testLoopbackPort(env: Record<string, string | undefined> = process.env): number | null {
  if (env.RYE_BOARD_PREVIEW_TEST_LOOPBACK !== "1") return null;
  const port = Number(env.RYE_BOARD_PREVIEW_TEST_PORT);
  return Number.isInteger(port) && port > 0 && port < 65536 ? port : null;
}

const defaultLookup = async (host: string) => (await dnsLookup(host, { all: true, verbatim: true })).map((a) => a.address);

/** Refuses an address that may not be read (throws `PreviewRefused`); resolves the host first. */
export async function checkPreviewUrl(url: URL, deps: PreviewDeps = {}): Promise<void> {
  if (url.protocol !== "http:" && url.protocol !== "https:") throw new PreviewRefused("Only http and https addresses.");
  if (url.username || url.password) throw new PreviewRefused("No credentials in the address.");
  const host = url.hostname.replace(/^\[|\]$/g, "").replace(/\.$/, "");
  // The one test-only exception: 127.0.0.1 on the configured port.
  if (deps.loopbackPort && host === "127.0.0.1" && url.port === String(deps.loopbackPort)) return;
  if (url.port && url.port !== "80" && url.port !== "443") throw new PreviewRefused("Only the standard ports.");
  if (!host || isLocalHost(host)) throw new PreviewRefused("Local and private hosts are refused.");
  let addresses: string[];
  if (isIP(host)) addresses = [host];
  else {
    try {
      addresses = await (deps.lookup ?? defaultLookup)(host);
    } catch {
      throw new PreviewRefused("The host wasn't found.");
    }
  }
  if (addresses.length === 0 || !addresses.every((a) => isPublicAddress(a) && !isLocalHost(a))) {
    throw new PreviewRefused("The host resolves to a local or private address.");
  }
}

/** Fetches with redirects followed by hand (at most 3), every hop checked; no cookies or credentials are sent. */
async function fetchChecked(start: URL, accept: string, signal: AbortSignal, deps: PreviewDeps): Promise<{ res: Response; url: URL }> {
  let url = start;
  for (let hop = 0; hop <= PREVIEW_MAX_REDIRECTS; hop++) {
    await checkPreviewUrl(url, deps);
    const res = await (deps.fetch ?? ((u, init) => fetch(u, init)))(url.href, {
      redirect: "manual",
      credentials: "omit",
      signal,
      headers: { "User-Agent": USER_AGENT, Accept: accept, "Accept-Language": "en" },
    });
    const location = res.headers.get("location");
    if (res.status >= 300 && res.status < 400 && location) {
      await res.body?.cancel().catch(() => {});
      url = new URL(location, url);
      continue;
    }
    return { res, url };
  }
  throw new PreviewRefused("Too many redirects.");
}

/** Reads at most `limit` bytes; `whole`: more than that is refused rather than cut. */
async function readUpTo(res: Response, limit: number, whole: boolean): Promise<Uint8Array | null> {
  const reader = res.body?.getReader();
  if (!reader) return new Uint8Array();
  const chunks: Uint8Array[] = [];
  let size = 0;
  try {
    while (true) {
      const { done, value } = await reader.read();
      if (done) break;
      chunks.push(value);
      size += value.byteLength;
      if (size > limit) {
        if (whole) return null;
        break;
      }
    }
  } finally {
    await reader.cancel().catch(() => {});
  }
  const out = new Uint8Array(Math.min(size, limit));
  let offset = 0;
  for (const c of chunks) {
    const part = c.subarray(0, out.length - offset);
    out.set(part, offset);
    offset += part.length;
    if (offset >= out.length) break;
  }
  return out;
}

function decode(bytes: Uint8Array, contentType: string): string {
  const charset = /charset=["']?([\w-]+)/i.exec(contentType)?.[1];
  try {
    return new TextDecoder(charset ?? "utf-8").decode(bytes);
  } catch {
    return new TextDecoder().decode(bytes);
  }
}

/** A picture, under the same rules: an image type by its header and its bytes (PNG, JPEG, GIF, WebP), within `limit`. */
async function fetchImage(raw: string, limit: number, signal: AbortSignal, deps: PreviewDeps): Promise<Uint8Array | null> {
  try {
    const { res } = await fetchChecked(new URL(raw), "image/png,image/jpeg,image/gif,image/webp;q=0.9", signal, deps);
    const type = res.headers.get("content-type")?.toLowerCase() ?? "";
    const declared = Number(res.headers.get("content-length") ?? "0");
    if (!res.ok || !type.startsWith("image/") || type.includes("svg") || declared > limit) {
      await res.body?.cancel().catch(() => {});
      return null;
    }
    const bytes = await readUpTo(res, limit, true);
    return bytes && bytes.length > 0 && sniffImage(bytes) ? bytes : null;
  } catch {
    return null;
  }
}

/** The file name a picture is stored under: the page's host and what it is. */
function pictureName(host: string, kind: "image" | "icon", bytes: Uint8Array): string {
  const ext = sniffImage(bytes) ?? "png";
  return `${host}-${kind === "icon" ? "icon" : "preview"}.${ext}`;
}

/** Reads a page's preview, or `null` when it can't be had (refused, unreachable, not a page). Never throws. */
export async function fetchLinkPreview(raw: string, deps: PreviewDeps = {}): Promise<FetchedPreview | null> {
  let start: URL;
  try {
    start = new URL(raw);
  } catch {
    return null;
  }
  start.hash = "";
  const signal = AbortSignal.timeout(deps.timeoutMs ?? PREVIEW_TIMEOUT_MS);
  try {
    const { res, url } = await fetchChecked(start, "text/html,application/xhtml+xml;q=0.9", signal, deps);
    const type = res.headers.get("content-type")?.toLowerCase() ?? "";
    const host = url.hostname.replace(/^www\./, "");
    if (!res.ok || !(type.includes("html") || type === "")) {
      await res.body?.cancel().catch(() => {});
      return null;
    }
    const html = decode((await readUpTo(res, PREVIEW_HTML_BYTES, false)) ?? new Uint8Array(), type);
    const meta = parseLinkPreview(html, url);
    const out: FetchedPreview = {
      host,
      ...(meta.title ? { title: meta.title } : {}),
      ...(meta.description ? { description: meta.description } : {}),
      ...(meta.siteName ? { site: meta.siteName } : {}),
    };
    // The picture: the page's own preview image, else its icon (drawn small).
    const picture = meta.image ? await fetchImage(meta.image, PREVIEW_IMAGE_BYTES, signal, deps) : null;
    if (picture) out.image = { bytes: picture, name: pictureName(host, "image", picture), kind: "image" };
    else if (meta.favicon) {
      const icon = await fetchImage(meta.favicon, PREVIEW_ICON_BYTES, signal, deps);
      if (icon) out.image = { bytes: icon, name: pictureName(host, "icon", icon), kind: "icon" };
    }
    return out.title || out.description || out.image ? out : null;
  } catch {
    return null;
  }
}
