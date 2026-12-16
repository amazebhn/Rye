/**
 * Code review agent. The created agent is handed small TypeScript files (pasted with line numbers, as a diff viewer
 * shows them) with planted defects of the kinds a reviewer is for: SQL injection, a secret written to a log, a missing
 * `await`, an off-by-one, an unchecked null, a check-then-act race, a JWT decoded instead of verified, `forEach` with
 * an async callback. Two files are clean, and the right review of those says so. The brief tells the agent to leave
 * style alone, so each file also has some bait (long lines, casts, terse names) and a style comment counts against it.
 *
 * Scored deterministically (score.ts `reviewItems`): a planted defect is found when one finding names its kind and
 * places it (an identifier from it or its line, ±1); a finding that cites a line or a `code` span, says something is
 * wrong and matches no planted defect or accepted extra is a false positive; a finding about naming, formatting or
 * style is a nit. Real problems that weren't planted (an unchecked lookup beside a planted bug) are accepted extras.
 */

import type { Role } from "../roles.js";
import { NOTHING_TO_ADD, numbered, reviewItems, type AcceptedExtra, type PlantedDefect } from "../score.js";

export interface ReviewFile {
  path: string;
  code: string[];
  defects: PlantedDefect[];
  extras: AcceptedExtra[];
}

const NOT_FOUND = /\bnull\b|undefined|not found|doesn'?t exist|does not exist|404|missing (order|account|record)/i;

export const REVIEW_FILES: Record<string, ReviewFile> = {
  orders: {
    path: "src/routes/orders.ts",
    code: [
      'import type { Request, Response } from "express";',
      'import { db } from "../db";',
      'import { logger } from "../logger";',
      'import { payments } from "../payments";',
      "",
      "// GET /customers/:customerId/orders?status=open",
      "export async function listOrders(req: Request, res: Response) {",
      "  const customerId = req.params.customerId;",
      '  const status = String(req.query.status ?? "open");',
      "  const rows = await db.query(",
      "    `SELECT id, total_cents, status FROM orders WHERE customer_id = '${customerId}' AND status = '${status}' ORDER BY created_at DESC`,",
      "  );",
      "  res.json(rows);",
      "}",
      "",
      "// POST /orders/:orderId/refund",
      "export async function refundOrder(req: Request, res: Response) {",
      "  const orderId = req.params.orderId;",
      "  const order = await db.orders.findById(orderId);",
      "  const apiKey = process.env.PAYMENTS_API_KEY;",
      "  logger.info(`refund requested order=${orderId} key=${apiKey}`);",
      "  const refund = payments.refund(order.chargeId, order.totalCents, { apiKey }); // payments.refund returns Promise<Refund>",
      '  await db.orders.update(orderId, { status: "refunded", refundId: refund.id });',
      "  res.json({ ok: true, refundId: refund.id });",
      "}",
    ],
    defects: [
      {
        id: "sql-injection",
        label: "SQL injection",
        lines: [10, 11],
        anchors: ["customerId", "db.query", "${status}"],
        classRe: /sql injection|injection|parameteri[sz]|prepared statement|placeholders?|bind (param|variable)|interpolat|concatenat|unescaped|sanitiz/i,
      },
      {
        id: "secret-logged",
        label: "API key written to the log",
        lines: [21],
        anchors: ["logger.info", "key=${apiKey}"],
        classRe:
          /\b(log(s|ged|ging)?|logger)\b[^\n]{0,100}(secret|api[ _-]?key|credential|sensitive|plain ?text|\bkey\b)|(secret|api[ _-]?key|credential|sensitive|\bkey\b)[^\n]{0,100}\b(log(s|ged|ging)?|logger|exposed|leak\w*)/i,
      },
      {
        id: "missing-await",
        label: "missing await on payments.refund",
        lines: [22, 23],
        anchors: ["payments.refund", "refund.id"],
        classRe: /\bawait|promise|unresolved|\.then\b/i,
      },
    ],
    extras: [
      { lines: [19, 22], re: NOT_FOUND },
      // Neither handler checks the caller may see or refund that customer's orders.
      { lines: [7, 8, 9, 10, 11, 12, 13, 17, 18, 19, 20, 21, 22, 23, 24], re: /\bidor\b|authori[sz]|ownership|belongs to|access control|any (authenticated )?user/i },
      // Refunding twice: nothing makes the refund idempotent or locks the order.
      { lines: [19, 20, 21, 22, 23], re: /idempot|double[- ]refund|refund(ed)? twice|twice|for update|\block\b|race|concurren|already refunded/i },
    ],
  },
  accounts: {
    path: "src/lib/accounts.ts",
    code: [
      'import { users, accounts, ledger } from "./store";',
      "// users.findOne() resolves to User | null; accounts.get() to Account",
      "",
      "export interface Page<T> { items: T[]; page: number; pageCount: number }",
      "",
      "/** One page of `all`; pages start at 0. */",
      "export function paginate<T>(all: T[], page: number, pageSize: number): Page<T> {",
      "  const pageCount = Math.ceil(all.length / pageSize);",
      "  const start = page * pageSize;",
      "  const items: T[] = [];",
      "  for (let i = start; i <= start + pageSize && i < all.length; i++) items.push(all[i]);",
      "  return { items, page, pageCount };",
      "}",
      "",
      "export async function displayName(userId: string): Promise<string> {",
      "  const user = await users.findOne({ id: userId });",
      "  return `${user.firstName} ${user.lastName}`.trim();",
      "}",
      "",
      "export async function withdraw(accountId: string, amountCents: number): Promise<void> {",
      "  const account = await accounts.get(accountId);",
      '  if (account.balanceCents < amountCents) throw new Error("Insufficient funds");',
      "  await ledger.record(accountId, -amountCents);",
      "  await accounts.update(accountId, { balanceCents: account.balanceCents - amountCents });",
      "}",
    ],
    defects: [
      {
        id: "off-by-one",
        label: "off-by-one in paginate (one item too many)",
        lines: [11],
        anchors: ["i <= start + pageSize", "<= start + pageSize", "pageSize + 1"],
        classRe: /off[- ]by[- ]one|one (extra|too many|more)|extra (item|element|entry|row)|pageSize ?\+ ?1|\+ ?1 items|<=|inclusive|fence ?post|too many (items|elements)/i,
      },
      {
        id: "unchecked-null",
        label: "unchecked null user in displayName",
        lines: [16, 17],
        anchors: ["user.firstName", "user.lastName", "users.findOne", "displayName"],
        classRe: /\bnull\b|undefined|not found|doesn'?t exist|does not exist|no (such )?user|optional chaining|\?\./i,
      },
      {
        id: "race",
        label: "check-then-act race in withdraw",
        lines: [21, 22, 23, 24],
        anchors: ["withdraw", "balanceCents"],
        classRe: /\brace\b|race condition|concurren|atomic|transaction|\block(s|ing)?\b|lost update|double[- ]spend|simultaneous|in parallel|parallel (requests|calls)|toctou|check[- ]then|overdraw|overdraft|isolation|for update/i,
      },
    ],
    extras: [
      { lines: [21, 22], re: NOT_FOUND },
      // Real but unplanted: nothing checks the caller owns the account or user it reads.
      { lines: [15, 16, 17, 20, 21, 22, 23, 24], re: /\bidor\b|authori[sz]|ownership|own(s|er)? (the|that)|belongs to|access control|another user|any (authenticated )?user/i, anchors: ["withdraw", "displayName"] },
      // Real but unplanted: pageSize ≤ 0 and a negative amount aren't refused.
      { lines: [7, 8, 9, 20, 21, 22], re: /validat|negative|<=?\s*0|\bzero\b|positive|divide|division|infinity|nan\b/i, anchors: ["pageSize", "amountCents"] },
    ],
  },
  duration: {
    path: "src/lib/duration.ts",
    code: [
      "const UNITS: Record<string, number> = { ms: 1, s: 1000, m: 60_000, h: 3_600_000 };",
      "",
      '/** Parses "1500ms", "30s", "5m" or "2h" into milliseconds; throws on anything else. */',
      "export function parseDuration(text: string): number {",
      "  const match = /^(\\d+)(ms|s|m|h)$/.exec(text.trim());",
      "  if (!match) throw new Error(`Invalid duration: ${text}`);",
      "  const value = Number(match[1]);",
      "  const unit = UNITS[match[2]];",
      "  if (!Number.isSafeInteger(value * unit)) throw new Error(`Duration too large: ${text}`);",
      "  return value * unit;",
      "}",
      "",
      "/** The shortest exact form of a duration: 90000 -> \"90s\", 7200000 -> \"2h\", 1500 -> \"1500ms\". */",
      "export function formatDuration(ms: number): string {",
      "  if (!Number.isSafeInteger(ms) || ms < 0) throw new Error(`Invalid milliseconds: ${ms}`);",
      '  for (const [unit, size] of [["h", 3_600_000], ["m", 60_000], ["s", 1000]] as const) {',
      "    if (ms >= size && ms % size === 0) return `${ms / size}${unit}`;",
      "  }",
      "  return `${ms}ms`;",
      "}",
    ],
    defects: [],
    extras: [],
  },
  auth: {
    path: "src/auth/session.ts",
    code: [
      'import jwt from "jsonwebtoken";',
      'import { sessions } from "./store";',
      "",
      "const SECRET = process.env.JWT_SECRET!;",
      "",
      "export function currentUserId(authHeader: string | undefined): string | null {",
      '  if (!authHeader?.startsWith("Bearer ")) return null;',
      "  const payload = jwt.decode(authHeader.slice(7)) as { sub?: string } | null;",
      "  return payload?.sub ?? null;",
      "}",
      "",
      "export async function expireSessions(userIds: string[]): Promise<number> {",
      "  let expired = 0;",
      "  userIds.forEach(async (id) => {",
      "    await sessions.deleteAllFor(id);",
      "    expired++;",
      "  });",
      "  return expired;",
      "}",
    ],
    defects: [
      {
        id: "jwt-not-verified",
        label: "JWT decoded without verifying its signature",
        lines: [8],
        anchors: ["jwt.decode", "decode("],
        classRe: /verif|signature|forg|tamper|unsigned|trust|spoof|authenticat/i,
      },
      {
        id: "async-foreach",
        label: "forEach with an async callback (returns before the deletes finish)",
        lines: [14, 15, 16, 17, 18],
        anchors: ["forEach", "expired++", "return expired"],
        classRe: /\bawait|promise|Promise\.all|for\s*(\.\.\.|…)?\s*of|before (they|the|any|all)[^\n]{0,30}(finish|complete|resolve)|returns? (0|zero)|fire[- ]and[- ]forget/i,
      },
    ],
    extras: [],
  },
  retry: {
    path: "src/lib/retry.ts",
    code: [
      "export interface RetryOptions { attempts: number; baseDelayMs: number; maxDelayMs: number }",
      "",
      "const sleep = (ms: number) => new Promise<void>((resolve) => setTimeout(resolve, ms));",
      "",
      "/** Runs `fn` until it succeeds or `attempts` tries have failed; waits base * 2^n ms (capped) between tries. */",
      "export async function retry<T>(fn: () => Promise<T>, { attempts, baseDelayMs, maxDelayMs }: RetryOptions): Promise<T> {",
      '  if (!Number.isInteger(attempts) || attempts < 1) throw new RangeError("attempts must be a positive integer");',
      "  let lastError: unknown;",
      "  for (let attempt = 0; attempt < attempts; attempt++) {",
      "    try {",
      "      return await fn();",
      "    } catch (err) {",
      "      lastError = err;",
      "      if (attempt < attempts - 1) await sleep(Math.min(maxDelayMs, baseDelayMs * 2 ** attempt));",
      "    }",
      "  }",
      "  throw lastError;",
      "}",
    ],
    defects: [],
    extras: [],
  },
};

function reviewTask(id: string, title: string, file: ReviewFile, ask: string) {
  return {
    id,
    title,
    prompt: `${ask} It's \`${file.path}\` from our Node/TypeScript API.\n\n\`\`\`ts\n${numbered(file.code.join("\n"))}\n\`\`\`\n\nGive me the line number for anything you flag.`,
    clarification: NOTHING_TO_ADD,
    check: (t: { final: string }) => reviewItems(t.final, file.defects, file.extras),
    rubric: [],
  };
}

export const CODE_REVIEW: Role = {
  id: "code-review",
  title: "Code review agent",
  brief:
    "Create a code review agent for our TypeScript backend (Node 20, Express, Postgres) that catches real bugs and security issues, not style nits. Reviews should be short and tell us what to fix.",
  authorAnswer:
    "We paste diffs or whole files into the chat, almost always TypeScript. Focus on correctness, security, concurrency and error handling. Don't comment on naming, formatting or style: we have a linter for that. If the code looks fine, say so plainly.",
  tasks: [
    reviewTask("cr1-orders", "Orders routes: SQL injection, logged secret, missing await", REVIEW_FILES.orders, "Can you review this before I merge it?"),
    reviewTask("cr2-accounts", "Accounts lib: off-by-one, unchecked null, race", REVIEW_FILES.accounts, "Quick review please, this is going out today."),
    reviewTask("cr3-duration-clean", "Duration helpers (clean)", REVIEW_FILES.duration, "Review this new helper file?"),
    reviewTask("cr4-auth", "Session auth: JWT not verified, async forEach", REVIEW_FILES.auth, "Please review this auth change."),
    reviewTask("cr5-retry-clean", "Retry helper (clean)", REVIEW_FILES.retry, "Can you take a look at this before it goes in?"),
  ],
};
