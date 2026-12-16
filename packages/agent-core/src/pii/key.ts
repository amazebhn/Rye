/**
 * PII mode: where the vault's key lives (docs/design/pii-mode.md §7).
 *
 * The vault (`pii-vault.db`) holds the real values, encrypted. Its 32-byte key is kept outside the
 * data dir where the system offers somewhere better: the macOS Keychain, through the `security`
 * command. Elsewhere, or when the Keychain can't be used, it is a file beside the vault readable
 * only by the user (mode 0600).
 *
 * **Tests never reach the Keychain.** A `KeySource` is injected wherever a vault is opened
 * (`memoryKeySource` in tests); the default source below refuses the Keychain under `bun test`
 * (`NODE_ENV=test`) and when `RYE_PII_KEYCHAIN=0`, and its Keychain item is named after the data
 * dir, so a throwaway data dir can never read or replace the key of the user's real one.
 */

import { spawnSync } from "node:child_process";
import { createHash, randomBytes } from "node:crypto";
import { chmodSync, existsSync, mkdirSync, readFileSync, writeFileSync } from "node:fs";
import { dirname, join, resolve } from "node:path";

export const KEY_BYTES = 32;
const KEYCHAIN_SERVICE = "Rye PII vault";
const SECURITY = "/usr/bin/security";

export interface KeySource {
  /** Where the key is kept, for Settings → Privacy. */
  readonly kind: "keychain" | "file" | "memory";
  /** The stored key, or null when there is none yet. Throws when the store can't be read. */
  load(): Buffer | null;
  store(key: Buffer): void;
}

/** A key that lives only in this process: tests, and chats whose vault can't be opened. */
export function memoryKeySource(key?: Buffer): KeySource {
  let held = key ?? null;
  return {
    kind: "memory",
    load: () => held,
    store: (k) => {
      held = k;
    },
  };
}

export function fileKeySource(path: string): KeySource {
  return {
    kind: "file",
    load() {
      if (!existsSync(path)) return null;
      const key = Buffer.from(readFileSync(path, "utf8").trim(), "hex");
      if (key.length !== KEY_BYTES) throw new Error(`the key file ${path} is damaged`);
      return key;
    },
    store(key) {
      mkdirSync(dirname(path), { recursive: true });
      writeFileSync(path, `${key.toString("hex")}\n`, { mode: 0o600 });
      // The mode above only applies to a new file.
      chmodSync(path, 0o600);
    },
  };
}

type Run = (args: string[], input?: string) => { status: number | null; stdout: string; stderr: string };

const runSecurity: Run = (args, input) => {
  const res = spawnSync(SECURITY, args, { encoding: "utf8", timeout: 10_000, ...(input !== undefined ? { input } : {}) });
  return { status: res.status, stdout: res.stdout ?? "", stderr: res.stderr ?? "" };
};

/**
 * The macOS Keychain, as a generic password of the service "Rye PII vault" whose account is the
 * data dir. The key is written through `security -i` (commands on standard input), so it never
 * appears in a process's argument list.
 */
export function keychainKeySource(account: string, run: Run = runSecurity): KeySource {
  return {
    kind: "keychain",
    load() {
      const res = run(["find-generic-password", "-s", KEYCHAIN_SERVICE, "-a", account, "-w"]);
      if (res.status === 44 || /could not be found/i.test(res.stderr)) return null;
      if (res.status !== 0) throw new Error(`the Keychain could not be read (${res.stderr.trim() || `exit ${res.status}`})`);
      const key = Buffer.from(res.stdout.trim(), "hex");
      if (key.length !== KEY_BYTES) throw new Error("the Keychain item for the PII vault is damaged");
      return key;
    },
    store(key) {
      // Account names are data dir paths: quoted, with quotes and backslashes escaped for `security -i`.
      const quoted = (s: string) => `"${s.replace(/\\/g, "\\\\").replace(/"/g, '\\"')}"`;
      const res = run(["-i"], `add-generic-password -U -s ${quoted(KEYCHAIN_SERVICE)} -a ${quoted(account)} -w ${key.toString("hex")}\n`);
      if (res.status !== 0) throw new Error(`the Keychain could not be written (${res.stderr.trim() || `exit ${res.status}`})`);
    },
  };
}

/** Whether this process may use the Keychain at all. */
export function keychainAllowed(env: NodeJS.ProcessEnv = process.env, platform: string = process.platform): boolean {
  if (platform !== "darwin") return false;
  if (env.NODE_ENV === "test") return false;
  if (env.RYE_PII_KEYCHAIN === "0") return false;
  return existsSync(SECURITY);
}

/**
 * The key source for a data dir: the Keychain where allowed, with the key file as its fallback
 * (a Keychain that can't be read or written, as in a session without a login keychain).
 */
export function defaultKeySource(dataDir: string, opts: { keychain?: boolean } = {}): KeySource {
  const file = fileKeySource(join(dataDir, "pii-vault.key"));
  if (!(opts.keychain ?? keychainAllowed())) return file;
  const account = resolve(dataDir);
  const keychain = keychainKeySource(account);
  let using: KeySource | null = null;
  const pick = (): KeySource => {
    if (using) return using;
    // A key file already there is the key this vault was made with.
    if (existsSync(join(dataDir, "pii-vault.key"))) return (using = file);
    try {
      keychain.load();
      return (using = keychain);
    } catch {
      return (using = file);
    }
  };
  return {
    get kind() {
      return pick().kind;
    },
    load: () => pick().load(),
    store(key) {
      const target = pick();
      if (target === file) return file.store(key);
      try {
        keychain.store(key);
        // Read it back: a key that was stored but can't be read again would lock the vault for good.
        const back = keychain.load();
        if (!back || !back.equals(key)) throw new Error("the Keychain did not return the key it was given");
      } catch {
        using = file;
        file.store(key);
      }
    },
  };
}

/** The stored key, or a new one, stored. */
export function loadOrCreateKey(source: KeySource): Buffer {
  const existing = source.load();
  if (existing) return existing;
  const key = randomBytes(KEY_BYTES);
  source.store(key);
  return key;
}

/** A short fingerprint that lets a vault tell it was opened with the key it was made with. */
export function keyCheck(key: Buffer): string {
  return createHash("sha256").update("rye-pii-vault-key-check\0").update(key).digest("hex").slice(0, 32);
}
