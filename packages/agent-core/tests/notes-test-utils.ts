import { mkdirSync, mkdtempSync, realpathSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { dirname, join } from "node:path";
import { NotesService, type NotesServiceOptions } from "../src/notes/service.js";

export interface TempVault {
  /** The scratch directory holding everything below. */
  root: string;
  /** The vault folder (inside `root`); not created until something is written. */
  dir: string;
  /** Where `notes.db` goes: beside the vault, never in it. */
  dbPath: string;
  /** Write a file straight to disk, as another program would. */
  write: (path: string, content: string | Uint8Array) => void;
  service: (options?: Partial<NotesServiceOptions>) => NotesService;
}

/** A throwaway vault under the system temp directory; never the user's. */
export async function withVault(fn: (vault: TempVault) => Promise<void> | void): Promise<void> {
  const root = realpathSync(mkdtempSync(join(tmpdir(), "rye-notes-test-")));
  const dir = join(root, "vault");
  const dbPath = join(root, "data", "notes.db");
  const services: NotesService[] = [];
  try {
    await fn({
      root,
      dir,
      dbPath,
      write: (path, content) => {
        const full = join(dir, path);
        mkdirSync(dirname(full), { recursive: true });
        writeFileSync(full, content);
      },
      service: (options = {}) => {
        const service = new NotesService({ dir, dbPath, ...options });
        services.push(service);
        return service;
      },
    });
  } finally {
    for (const service of services) service.close();
    rmSync(root, { recursive: true, force: true });
  }
}

/** For `test("…", vault(async (v) => {…}))`. */
export const vault = (fn: (vault: TempVault) => Promise<void> | void) => () => withVault(fn);
