/**
 * The Whisper models dictation can run (with the default transcriber, mlx_whisper), and whether each is on this
 * machine already. Any mlx-community Whisper build works; these are the ones offered by name.
 */

import { existsSync, readdirSync } from "node:fs";
import { homedir } from "node:os";
import { isAbsolute, join } from "node:path";
import { DEFAULT_MODEL } from "./transcribe.js";

export interface SttModelChoice {
  id: string;
  label: string;
  /** What it is good for, in a few words. */
  note: string;
  /** Approximate download size. */
  size: string;
}

export const STT_MODELS: SttModelChoice[] = [
  { id: DEFAULT_MODEL, label: "Large v3 Turbo", note: "Accurate and fast, all languages (default)", size: "1.6 GB" },
  { id: "mlx-community/whisper-large-v3-turbo-q4", label: "Large v3 Turbo, 4-bit", note: "Nearly as accurate, a third of the size", size: "0.5 GB" },
  { id: "mlx-community/whisper-large-v3-mlx", label: "Large v3", note: "Most accurate, slowest", size: "3.1 GB" },
  { id: "mlx-community/distil-whisper-large-v3", label: "Distil Large v3", note: "English only, fast", size: "1.5 GB" },
  { id: "mlx-community/whisper-medium-mlx", label: "Medium", note: "All languages", size: "1.5 GB" },
  { id: "mlx-community/whisper-small-mlx", label: "Small", note: "Quick, less accurate", size: "0.5 GB" },
  { id: "mlx-community/whisper-small.en-mlx", label: "Small, English", note: "Quick, English only", size: "0.5 GB" },
  { id: "mlx-community/whisper-base-mlx", label: "Base", note: "Very quick, rough", size: "0.15 GB" },
  { id: "mlx-community/whisper-tiny-mlx", label: "Tiny", note: "Fastest, roughest", size: "0.08 GB" },
];

/** A Hugging Face repo ("owner/name") or an absolute path to a model folder. Nothing that could read as an option. */
export function validSttModel(model: string): boolean {
  const m = model.trim();
  if (!m || m.length > 300 || m.startsWith("-")) return false;
  if (isAbsolute(m)) return !m.includes("\0");
  return /^[A-Za-z0-9][A-Za-z0-9._-]*\/[A-Za-z0-9][A-Za-z0-9._-]*$/.test(m);
}

/** The model dictation runs: the setting, else config.toml's `speech.stt_model`, else the default. */
export function sttModel(speech: { stt_model: string }): string {
  const m = speech.stt_model.trim();
  return m && validSttModel(m) ? m : DEFAULT_MODEL;
}

/** Hugging Face's download cache (HF_HUB_CACHE, else HF_HOME/hub, else ~/.cache/huggingface/hub). */
export function hfHubCache(env: NodeJS.ProcessEnv = process.env, home = homedir()): string {
  if (env.HF_HUB_CACHE) return env.HF_HUB_CACHE;
  if (env.HF_HOME) return join(env.HF_HOME, "hub");
  return join(home, ".cache", "huggingface", "hub");
}

/** Whether the model is on this machine: a local folder, or a repo with a downloaded snapshot. */
export function sttModelDownloaded(model: string, cache = hfHubCache()): boolean {
  if (isAbsolute(model)) return existsSync(model);
  const snapshots = join(cache, `models--${model.replace("/", "--")}`, "snapshots");
  try {
    return readdirSync(snapshots).length > 0;
  } catch {
    return false;
  }
}
