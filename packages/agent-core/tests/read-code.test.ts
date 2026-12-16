import { afterAll, beforeAll, describe, expect, test } from "bun:test";
import { mkdirSync, mkdtempSync, rmSync, symlinkSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { settings } from "../src/config.js";
import { codeSearch, parseRgOutput, readCode } from "../src/tools/code-search.js";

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
  // For code_search_tool: a one-line file, and a hit with context that holds ":12:" and a second match after it.
  writeFileSync(join(dir, "shop", "src", "fees.ts"), "export const shippingFee = 3;");
  writeFileSync(
    join(dir, "shop", "src", "orders.ts"),
    ["const a = 1;", "const b = 2;", 'const at = "10:12:30";', "// totals", "total += shippingFee;", "log(shippingFee);", "const z = 26;", ""].join("\n"),
  );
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

/** The hits of a code_search_tool result: header line → the lines under it. */
function hitsOf(out: string): Map<string, string[]> {
  const hits = new Map<string, string[]>();
  for (const block of out.split("\n\n")) {
    const [head, ...body] = block.split("\n");
    if (head.startsWith("[")) hits.set(head, body);
  }
  return hits;
}

describe("code_search_tool on the checkout", () => {
  test("ripgrep's output: every line numbered, the match line included, grouped by file", () => {
    const out = [
      "/r/src/orders.ts\x003-const at = \"10:12:30\";",
      "/r/src/orders.ts\x004-// totals",
      "/r/src/orders.ts\x005:total += shippingFee;",
      "/r/src/orders.ts\x006:log(shippingFee);",
      "/r/src/orders.ts\x007-const z = 26;",
      "--",
      "/r/src/fees.ts\x001:export const shippingFee = 3;",
      "",
    ].join("\n");
    const matches = parseRgOutput(out, 10);
    expect(matches.map((m) => [m.file, m.lineNumber])).toEqual([["/r/src/orders.ts", 5], ["/r/src/fees.ts", 1]]);
    expect(matches[0].context).toEqual([
      '  3: const at = "10:12:30";',
      "  4: // totals",
      "  5: total += shippingFee;",
      "  6: log(shippingFee);",
      "  7: const z = 26;",
    ]);
    expect(matches[1].context).toEqual(["  1: export const shippingFee = 3;"]);
    expect(parseRgOutput(out, 1)).toHaveLength(1);
  });

  for (const ripgrep of [true, false]) {
    test(`a hit shows its own line, numbered, once (${ripgrep ? "ripgrep" : "without ripgrep"})`, () => {
      const saved = settings.code_search.use_ripgrep;
      settings.code_search.use_ripgrep = ripgrep;
      try {
        const out = codeSearch({ pattern: "shippingFee", repo_name: "shop", context_lines: 2 });
        const hits = hitsOf(out);
        // A one-line file used to come back with an empty body.
        expect(hits.get("[shop] src/fees.ts:1")).toEqual(["  1: export const shippingFee = 3;"]);
        const orders = hits.get("[shop] src/orders.ts:5")!;
        expect(orders.slice(0, 4)).toEqual(['  3: const at = "10:12:30";', "  4: // totals", "  5: total += shippingFee;", "  6: log(shippingFee);"]);
        // No line twice, and nothing read as a hit of its own from inside the context ("10:12:30").
        expect(new Set(orders).size).toBe(orders.length);
        expect([...hits.keys()].every((h) => /^\[shop\] src\/(fees|orders)\.ts:\d+$/.test(h))).toBe(true);
        // A hit's header is what read_code_tool takes.
        expect(readCode({ path: "[shop] src/orders.ts:5" })).toContain("  5: total += shippingFee;");
      } finally {
        settings.code_search.use_ripgrep = saved;
      }
    });
  }

  test("context_lines 0 still shows the matching line", () => {
    const hits = hitsOf(codeSearch({ pattern: "shippingFee = 3", repo_name: "shop", context_lines: 0 }));
    expect(hits.get("[shop] src/fees.ts:1")).toEqual(["  1: export const shippingFee = 3;"]);
  });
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
