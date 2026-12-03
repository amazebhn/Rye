import { afterAll, beforeAll, describe, expect, test } from "bun:test";
import { mkdirSync, mkdtempSync, rmSync, symlinkSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { settings } from "../src/config.js";
import { readCode } from "../src/tools/code-search.js";

let dir: string;
let outside: string;
const saved = { repos: settings.code_search.repos, root: settings.code_search.repos_root };

beforeAll(() => {
  dir = mkdtempSync(join(tmpdir(), "rye-read-code-test-"));
  outside = join(dir, "outside-secret.txt");
  writeFileSync(outside, "TOP SECRET\n");
  for (const name of ["shop", "billing"]) mkdirSync(join(dir, name, "src"), { recursive: true });
  writeFileSync(join(dir, "shop", "src", "refund.ts"), Array.from({ length: 1_000 }, (_, i) => `const line${i + 1} = ${i + 1};`).join("\n") + "\n");
  writeFileSync(join(dir, "shop", "src", "small.ts"), "export const a = 1;\nexport const b = 2;\n");
  writeFileSync(join(dir, "shop", "README.md"), "# Shop\n");
  writeFileSync(join(dir, "billing", "README.md"), "# Billing\n");
  writeFileSync(join(dir, "shop", ".env"), "DB_PASSWORD=hunter2\n");
  writeFileSync(join(dir, "shop", "src", "logo.bin"), Buffer.from([0, 1, 2, 0, 255, 0]));
  writeFileSync(join(dir, "shop", "src", "empty.ts"), "");
  symlinkSync(outside, join(dir, "shop", "src", "link.txt"));
  settings.code_search.repos = [
    { name: "shop", path: join(dir, "shop") },
    { name: "billing", path: join(dir, "billing") },
  ] as typeof settings.code_search.repos;
  settings.code_search.repos_root = "";
});
afterAll(() => {
  settings.code_search.repos = saved.repos;
  settings.code_search.repos_root = saved.root;
  rmSync(dir, { recursive: true, force: true });
});

describe("read_code_tool", () => {
  test("a small file comes back whole, numbered like search context", () => {
    expect(readCode({ path: "src/small.ts", repo_name: "shop" })).toBe("[shop] src/small.ts — all 2 lines\n  1: export const a = 1;\n  2: export const b = 2;");
  });

  test("without a range a long file gives its first 400 lines and says how to go on", () => {
    const out = readCode({ path: "src/refund.ts" });
    expect(out.startsWith("[shop] src/refund.ts — lines 1–400 of 1,000\n  1: const line1 = 1;")).toBe(true);
    expect(out).toContain("\n  400: const line400 = 400;\n");
    expect(out).not.toContain("  401: ");
    expect(out).toContain("(600 more lines — call again with start_line=401)");
  });

  test("a range, and a range past the end", () => {
    const out = readCode({ path: "src/refund.ts", start_line: 990, end_line: 2_000 });
    expect(out.startsWith("[shop] src/refund.ts — lines 990–1000 of 1,000")).toBe(true);
    expect(out).not.toContain("more lines");
    expect(readCode({ path: "src/refund.ts", start_line: 5_000 })).toContain("there is no line 5000");
  });

  test("at most 800 lines a call", () => {
    const out = readCode({ path: "src/refund.ts", start_line: 1, end_line: 1_000 });
    expect(out).toContain("lines 1–800 of 1,000");
    expect(out).toContain("call again with start_line=801; a call returns at most 800 lines");
  });

  test("a path as a search result prints it: the repo in brackets and the hit's line", () => {
    const out = readCode({ path: "[shop] src/refund.ts:500" });
    expect(out.startsWith("[shop] src/refund.ts — lines 440–560 of 1,000")).toBe(true);
    expect(readCode({ path: "src/refund.ts", around_line: 10 })).toContain("lines 1–70 of 1,000");
  });

  test("a path in several repos asks which; a missing one says where to look", () => {
    expect(readCode({ path: "README.md" })).toContain("exists in several repos: shop, billing");
    expect(readCode({ path: "README.md", repo_name: "billing" })).toContain("# Billing");
    expect(readCode({ path: "src/nope.ts" })).toContain("No file 'src/nope.ts' in 2 repo(s)");
    expect(readCode({ path: "src/small.ts", repo_name: "unknown" })).toContain("No repositories found matching 'unknown'");
    expect(readCode({ path: "" })).toContain("Say which file");
  });

  test("never leaves the repo: no absolute path, no '..', no symlink out", () => {
    for (const path of [outside, "../outside-secret.txt", "src/../../outside-secret.txt", "src/link.txt"]) {
      const out = readCode({ path, repo_name: "shop" });
      expect(out).not.toContain("TOP SECRET");
      expect(out).toMatch(/Can't read|No file/);
    }
  });

  test("secrets files and binary files are refused", () => {
    const env = readCode({ path: ".env", repo_name: "shop" });
    expect(env).toContain("credentials or secrets file");
    expect(env).not.toContain("hunter2");
    for (const path of ["config/.env.production", "deploy/id_rsa", "certs/server.pem", "secrets.yaml", "aws/credentials"]) {
      expect(readCode({ path, repo_name: "shop" })).toContain("credentials or secrets file");
    }
    // Ordinary files with similar names are fine to look for.
    expect(readCode({ path: "src/environment.ts", repo_name: "shop" })).toContain("No file");
    expect(readCode({ path: "src/logo.bin", repo_name: "shop" })).toContain("binary");
    expect(readCode({ path: "src/empty.ts", repo_name: "shop" })).toContain("is empty");
  });
});
