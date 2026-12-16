/**
 * What setup knows about Ollama (docs/design/onboarding.md §4.2): whether it answers, its version, what is
 * installed, and which feature needs which version. Every network call goes through an injected `fetch`, so tests
 * talk to a stub, never to the user's Ollama.
 */

import { forgetOllamaDecisionModels } from "../decision/ollama.js";
import { forgetOllamaModelList } from "../embeddings/models.js";
import { forgetOllamaChatModels } from "../llm-provider.js";

/** The oldest Ollama each feature works with. Only features in use are checked. */
export const OLLAMA_MINIMUMS: { feature: string; needs: string; why: string }[] = [
  { feature: "decision", needs: "0.35.1", why: "fast routing (decision models)" },
];

/** The newest Ollama Rye was last checked against: shown as information, never as a failure. */
export const OLLAMA_CHECKED = "0.40.4";

/** Compares two dotted versions ("0.35.1" vs "0.4.0"); pre-release suffixes are ignored. */
export function compareVersions(a: string, b: string): number {
  const parts = (v: string) => v.replace(/^v/, "").split(/[-+]/)[0].split(".").map((n) => Number.parseInt(n, 10) || 0);
  const x = parts(a);
  const y = parts(b);
  for (let i = 0; i < Math.max(x.length, y.length); i++) {
    const d = (x[i] ?? 0) - (y[i] ?? 0);
    if (d !== 0) return d < 0 ? -1 : 1;
  }
  return 0;
}

/** The first feature in use that this version is too old for, or null. */
export function versionShortfall(version: string, features: string[]): { needs: string; why: string } | null {
  for (const m of OLLAMA_MINIMUMS) {
    if (features.includes(m.feature) && compareVersions(version, m.needs) < 0) return { needs: m.needs, why: m.why };
  }
  return null;
}

export interface OllamaModelSeen {
  name: string;
  size: number;
  capabilities: string[];
}

export interface OllamaProbe {
  reachable: boolean;
  version: string | null;
  models: OllamaModelSeen[];
  /** The connection error, when it didn't answer. */
  error?: string;
  /** Ollama answered /api/show without `capabilities` (too old to say what a model can do). */
  noCapabilities: boolean;
}

/** Asks Ollama for its version, then (when it answers) what it has installed and what each model can do. */
export async function probeOllama(baseUrl: string, fetchFn: typeof fetch, timeoutMs = 2000): Promise<OllamaProbe> {
  const base = baseUrl.replace(/\/+$/, "");
  let version: string | null = null;
  try {
    const res = await fetchFn(`${base}/api/version`, { signal: AbortSignal.timeout(timeoutMs) });
    if (!res.ok) throw new Error(`Ollama answered HTTP ${res.status}`);
    const body = (await res.json().catch(() => ({}))) as { version?: unknown };
    version = typeof body.version === "string" ? body.version : null;
  } catch (err) {
    return { reachable: false, version: null, models: [], error: err instanceof Error ? err.message : String(err), noCapabilities: false };
  }
  let models: OllamaModelSeen[] = [];
  let noCapabilities = false;
  try {
    const res = await fetchFn(`${base}/api/tags`, { signal: AbortSignal.timeout(timeoutMs) });
    const listed = res.ok ? (((await res.json()) as { models?: Array<{ name?: unknown; size?: unknown }> }).models ?? []) : [];
    models = await Promise.all(
      listed
        .filter((m): m is { name: string; size?: unknown } => typeof m.name === "string")
        .map(async (m) => {
          const size = typeof m.size === "number" ? m.size : 0;
          try {
            const show = await fetchFn(`${base}/api/show`, {
              method: "POST",
              headers: { "Content-Type": "application/json" },
              body: JSON.stringify({ model: m.name }),
              signal: AbortSignal.timeout(timeoutMs),
            });
            const info = show.ok ? ((await show.json()) as { capabilities?: unknown }) : {};
            if (show.ok && !Array.isArray(info.capabilities)) noCapabilities = true;
            const capabilities = Array.isArray(info.capabilities) ? info.capabilities.filter((c): c is string => typeof c === "string") : [];
            return { name: m.name, size, capabilities };
          } catch {
            return { name: m.name, size, capabilities: [] };
          }
        }),
    );
  } catch {
    // Answered its version but not the list: treated as running with nothing installed.
  }
  return { reachable: true, version, models, noCapabilities };
}

/** "nomic-embed-text" and "nomic-embed-text:latest" are the same model. */
export const sameOllamaModel = (a: string, b: string) => a.replace(/:latest$/, "") === b.replace(/:latest$/, "");

/** Whether `name` is installed: an exact tag, or the base name of a tag when no tag is given ("clef-flash" ↔ "clef-flash:9b"). */
export function hasOllamaModel(models: OllamaModelSeen[], name: string): boolean {
  if (models.some((m) => sameOllamaModel(m.name, name))) return true;
  return !name.includes(":") && models.some((m) => m.name.split(":")[0] === name);
}

/** Whether an Ollama address is this computer (Rye may start it only then). */
export function isLocalOllama(baseUrl: string): boolean {
  try {
    const host = new URL(baseUrl).hostname.replace(/^\[|\]$/g, "");
    return host === "localhost" || host === "127.0.0.1" || host === "::1" || host === "0.0.0.0";
  } catch {
    return false;
  }
}

/** After a download, every cached list of Ollama's models is stale (the three caches of §2). */
export function forgetOllamaModels(): void {
  forgetOllamaModelList();
  forgetOllamaDecisionModels();
  forgetOllamaChatModels();
}
