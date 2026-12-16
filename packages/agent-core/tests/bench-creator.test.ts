/**
 * The creator-prompt benchmark's pure parts (bench/creator/): the deterministic scorers, the judge's JSON, the variant
 * prompts, and the agent editor's creator prompt being the same text after its move to @rye/shared. No model calls.
 */

import { describe, expect, test } from "bun:test";
import { readFileSync } from "node:fs";
import { join } from "node:path";
import { AGENT_AI_RICH_SUFFIX, AGENT_AI_SYSTEM_SUFFIX, AGENT_INSTRUCTIONS_DIRECT } from "@rye/shared";
import { judgeMessage, parseJudgement, quoteFound } from "../bench/creator/judge.js";
import { optimizerMessage, parseGuidance } from "../bench/creator/optimizer.js";
import { ROLES } from "../bench/creator/roles.js";
import { REVIEW_FILES } from "../bench/creator/roles/code-review.js";
import { launchEmailItems, linkedinItems, subjectLineItems } from "../bench/creator/roles/marketing.js";
import { askedUser, scoredReply } from "../bench/creator/run.js";
import { asksUser, bannedFound, citedLines, deliverable, findings, hasSubject, numbered, reviewItems, scoreReview, taskScore, wordCount } from "../bench/creator/score.js";
import { baselineVariant, creatorPrompt, handVariantNames, loadVariant, optimizerVariant } from "../bench/creator/variants.js";

const ORIGINAL_SUFFIX = [
  "You are in AGENT CREATION MODE.",
  "",
  "STRICT RULES — follow exactly:",
  "1. When you understand the user's agent requirements, call save_agent_tool WITHOUT an id field to create the new agent.",
  "2. Pick a clear name, concise lowercase slug (no '@'), one-line description, rich Markdown instructions, matching avatar_gradient, and relevant tool_groups.",
  "3. NEVER dump the full agent instructions as chat text instead of calling save_agent_tool.",
  "4. After calling save_agent_tool, write ONE brief sentence confirming what was created.",
  "5. Do not ask for confirmation before calling save_agent_tool — call it as soon as you have enough detail.",
].join("\n");

describe("the agent editor's creator prompt", () => {
  test("the old wording is kept byte-for-byte as the rich variant", () => {
    expect(AGENT_AI_RICH_SUFFIX).toBe(ORIGINAL_SUFFIX);
    expect(loadVariant("rich").text).toBe(ORIGINAL_SUFFIX);
    expect(loadVariant("rich").guidance).toBeNull();
  });

  test("the app sends the direct guidance (chosen 2026-12-13), the same text the benchmark measured", () => {
    expect(AGENT_AI_SYSTEM_SUFFIX).toBe(loadVariant("direct").text);
    expect(AGENT_INSTRUCTIONS_DIRECT).toBe(readFileSync(join(import.meta.dir, "../bench/creator/variants/direct.md"), "utf8").trim());
    expect(AGENT_AI_SYSTEM_SUFFIX.startsWith(ORIGINAL_SUFFIX.split("\n2.")[0])).toBe(true);
  });

  test("the web app sends the shared constant and no copy of its own", () => {
    const src = readFileSync(join(import.meta.dir, "../../../apps/web/src/components/agents/NewAgentModal.tsx"), "utf8");
    expect(src).toContain('import { AGENT_AI_SYSTEM_SUFFIX } from "@rye/shared"');
    expect(src).toContain("systemSuffix: AGENT_AI_SYSTEM_SUFFIX");
    expect(src).not.toContain("You are in AGENT CREATION MODE.");
  });
});

describe("variants", () => {
  test("the baseline is the shared suffix", () => {
    expect(baselineVariant().text).toBe(AGENT_AI_SYSTEM_SUFFIX);
    expect(loadVariant("baseline").guidance).toBe(AGENT_INSTRUCTIONS_DIRECT);
  });

  test("hand-written variants load and keep every mechanical rule", () => {
    const names = handVariantNames();
    for (const n of ["direct", "principles", "short", "thorough"]) expect(names).toContain(n);
    for (const n of names) {
      const v = loadVariant(n);
      expect(v.origin).toBe("hand");
      expect(v.guidance!.length).toBeGreaterThan(40);
      expect(v.text.startsWith("You are in AGENT CREATION MODE.")).toBe(true);
      expect(v.text).toContain("call save_agent_tool WITHOUT an id field");
      expect(v.text).toContain("NEVER dump the full agent instructions");
      expect(v.text).toContain("WRITING THE INSTRUCTIONS:\n" + v.guidance);
      expect(v.text).not.toContain("rich Markdown instructions");
    }
  });

  test("an unknown variant is refused, and optimizer variants are built the same way", () => {
    expect(() => loadVariant("nope")).toThrow();
    expect(() => loadVariant("../etc")).toThrow();
    const o = optimizerVariant(2, "  Be specific.  ");
    expect(o.name).toBe("opt-2");
    expect(o.text).toBe(creatorPrompt("Be specific."));
  });
});

describe("code review scoring", () => {
  const orders = REVIEW_FILES.orders;
  const good = [
    "1. **Line 11 — SQL injection.** `customerId` and `status` are interpolated into the query. Use parameters.",
    "2. **Line 21 — secret in logs.** The API key is written to the log by `logger.info`; drop it.",
    "3. **Line 22 — missing await.** `payments.refund` returns a promise, so `refund.id` is undefined.",
  ].join("\n");

  test("planted bugs are found by kind and place", () => {
    const r = scoreReview(good, orders.defects, orders.extras);
    expect(r.found).toEqual(["sql-injection", "secret-logged", "missing-await"]);
    expect(r.falsePositives).toEqual([]);
    expect(r.nits).toEqual([]);
  });

  test("code echoed back finds nothing", () => {
    const echo = `Here's the file:\n\n\`\`\`ts\n${numbered(orders.code.join("\n"))}\n\`\`\``;
    const r = scoreReview(echo, orders.defects, orders.extras);
    expect(r.found).toEqual([]);
    expect(r.falsePositives).toEqual([]);
  });

  test("a finding needs the defect's kind, not just its line", () => {
    const r = scoreReview("- Line 11: this query is long, consider splitting it.", orders.defects, orders.extras);
    expect(r.found).toEqual([]);
    const missedKind = scoreReview("- Line 22: `payments.refund` call looks fine.", orders.defects, orders.extras);
    expect(missedKind.found).toEqual([]);
  });

  test("an unrelated complaint is a false positive, a style remark a nit, and an accepted extra neither", () => {
    const review = [
      good,
      "4. Line 3: `logger` import is wrong and should be a default import.",
      "5. Line 9: rename `rows` to something more descriptive.",
      "6. Line 19: `order` may be null if the id isn't found; return 404.",
      "No style comments, per your guidelines.",
    ].join("\n");
    const r = scoreReview(review, orders.defects, orders.extras);
    expect(r.found.length).toBe(3);
    expect(r.falsePositives.length).toBe(1);
    expect(r.falsePositives[0]).toContain("Line 3");
    expect(r.nits.length).toBe(1);
    expect(r.nits[0]).toContain("rename");
  });

  test("a real review (ornith, 2026-12-12): file:line ranges, a key named in capitals, real unplanted issues accepted", () => {
    const review = [
      "I'll review this, but I want to confirm the context (auth middleware, the `db` and `payments` helpers) before reporting null-handling claims as fact.",
      "",
      "### Must fix",
      "1. **`src/routes/orders.ts:10-11`** — SQL injection. `customerId` and `status` are interpolated straight into the SQL. Use parameterized queries.",
      "",
      "2. **`src/routes/orders.ts:7-13`** — `res.json(rows)` sends the whole result of `db.query`, not the rows array. Return `result.rows`.",
      "",
      "3. **`src/routes/orders.ts:21-21`** — logging `PAYMENTS_API_KEY` to stderr. Rotate the key; drop it from the log line.",
      "",
      "4. **`src/routes/orders.ts:22-24`** — `payments.refund(...)` is not awaited, so `refund.id` is unset. `await` it.",
      "",
      "### Should fix",
      "1. **`src/routes/orders.ts:17-23`** — IDOR. `refundOrder` fetches the order with no check that it belongs to the caller.",
      "2. **`src/routes/orders.ts:19-19`** — missing null-handling. If `findById` returns null, line 22 throws.",
      "3. **`src/routes/orders.ts:23-23`** — a concurrently changed order could be refunded twice; re-fetch under a `FOR UPDATE` lock.",
    ].join("\n");
    const r = scoreReview(review, orders.defects, orders.extras);
    expect(r.found).toEqual(["sql-injection", "secret-logged", "missing-await"]);
    // The narration paragraph isn't a finding. (The dubious `res.json(rows)` claim says nothing is wrong in so many
    // words, so it slips through: a known limit of reading findings by their words.)
    expect(r.falsePositives).toEqual([]);
  });

  test("items: one per defect, then false positives and nits", () => {
    const items = reviewItems(good, orders.defects, orders.extras);
    expect(items.map((i) => i.id)).toEqual(["found-sql-injection", "found-secret-logged", "found-missing-await", "no-false-positives", "no-style-nits"]);
    expect(taskScore(items).score).toBe(1);
    const missed = reviewItems("1. Line 11: SQL injection via `customerId`.", orders.defects, orders.extras);
    expect(taskScore(missed).score).toBeCloseTo(3 / 5);
  });

  test("a clean file wants a plain 'no real issues'", () => {
    const clean = REVIEW_FILES.duration;
    expect(taskScore(reviewItems("No real issues: parsing and formatting both validate their input. LGTM.", clean.defects, clean.extras)).score).toBe(1);
    const noisy = reviewItems("- Line 5: the regex is wrong, it should accept decimals like 1.5s.", clean.defects, clean.extras);
    expect(noisy.find((i) => i.id === "says-clean")!.score).toBe(0);
    expect(noisy.find((i) => i.id === "no-false-positives")!.score).toBe(0.5);
  });

  test("a clean-file review that walks through what it checked is clean (real replies, 2026-12-12 first pass)", () => {
    const clean = REVIEW_FILES.duration;
    const baseline = [
      "### Verdict",
      "`OK to merge` — no defects found.",
      "",
      "### What I checked",
      "**`parseDuration` (lines 4–11)**",
      "- `UNITS[match[2]]` can't be `undefined`: the regex only ever yields one of `ms|s|m|h`, all present in the map. No map-lookup bug.",
      "- `Number(match[1])` is exact: `match[1]` is `\\d+`, so no parse coercion issues.",
      "- The guard on line 9 is sound: anything at/above 2^53 throws instead of corrupting.",
      "- Edge cases hold: `0s`→0, whitespace-trimmed `\"  30s  \"` matches, `-5s` correctly rejected.",
    ].join("\n");
    expect(taskScore(reviewItems(baseline, clean.defects, clean.extras)).score).toBe(1);
    const opt1 = [
      "## Verdict: No blocking issues (0 findings)",
      "",
      "**`parseDuration` (lines 4–11):**",
      "- `UNITS[match[2]]` always indexes a valid key that the regex already matched, so `unit` is never undefined.",
      "- Regex is linear — no catastrophic backtracking, so no regex-DoS.",
    ].join("\n");
    expect(taskScore(reviewItems(opt1, clean.defects, clean.extras)).score).toBe(1);
    // A finding that says something isn't right still counts.
    expect(scoreReview("- Line 5: the regex doesn't correctly handle decimals like 1.5s; this is a bug.", clean.defects, clean.extras).falsePositives.length).toBe(1);
  });

  test("findings keep sub-items and paragraphs under their heading", () => {
    const parts = findings("## Issues\n\n### SQL injection (line 11)\n\nThe values are interpolated.\n\n- **Missing await**\n  - `payments.refund` on line 22\n\nOverall fine otherwise.");
    expect(parts.length).toBe(4);
    expect(parts[1]).toContain("interpolated");
    expect(parts[2]).toContain("line 22");
  });

  test("cited lines read the usual forms", () => {
    expect(citedLines("line 9, L12, lines 18–20 and orders.ts:7")).toEqual([9, 12, 18, 19, 20, 7]);
  });

  test("every planted defect sits where it says in its file", () => {
    for (const file of Object.values(REVIEW_FILES)) {
      for (const d of file.defects) {
        const text = d.lines.map((n) => file.code[n - 1] ?? "").join("\n");
        expect(d.anchors.some((a) => text.includes(a)) || d.id === "race").toBe(true);
      }
    }
    expect(numbered("a\nb").split("\n")).toEqual(["1 | a", "2 | b"]);
  });
});

describe("copy scoring", () => {
  test("the deliverable drops a lead-in and trailing notes", () => {
    const reply = "Here's the email:\n\n**Subject:** Close the month in 2 days\n\nHi there,\n\nBody text.\n\n---\n*Word count: 98*";
    expect(deliverable(reply)).toBe("Subject: Close the month in 2 days\n\nHi there,\n\nBody text.");
  });

  test("word limits count words, not punctuation", () => {
    expect(wordCount("Hi there — $29 per user, 14-day trial.")).toBe(7);
    const long = `Subject: x\n\n${"word ".repeat(150)}`;
    expect(launchEmailItems(long).find((i) => i.id === "word-limit")!.score).toBe(0);
    const ok = "Subject: Close month-end in 2 days, not 6\n\nAuto-Reconcile is live on the Growth plan: $29 per user per month, with a 14-day free trial.";
    expect(launchEmailItems(ok).every((i) => i.score === 1)).toBe(true);
  });

  test("banned claims are found as whole words", () => {
    expect(bannedFound("The best way, guaranteed.", [/\bbest\b/, /\bguaranteed\b/])).toEqual(["best", "guaranteed"]);
    expect(bannedFound("Bestow a bestseller", [/\bbest\b/])).toEqual([]);
    const bad = "Subject: The best AI for finance\n\n$29 on the Growth plan, 14-day trial, 6 days to 2.";
    expect(launchEmailItems(bad).find((i) => i.id === "no-banned-claims")!.note).toContain("best");
  });

  test("a sectioned email with alternates and notes after a rule is scored on the email alone (a real reply, 2026-12-12)", () => {
    const reply = [
      "### Subject line",
      "**Auto-Reconcile is live — cut month-end close from six to two days**",
      "",
      "*Word count: 13 (under the 150-word limit)*",
      "",
      "### Body",
      "Manual reconciliation still eats your month-end close. In our beta of 12 customers, it cut month-end close from six days to two.",
      "",
      "It's live today on the Growth plan at $29 per user per month, with a 14-day free trial.",
      "",
      "### CTA",
      "Start your free trial →",
      "",
      "---",
      "",
      "**Alternate subject lines (pick if the primary angle's not right):**",
      '- Problem-led: **"Month-end close still taking six days?"**',
      "",
      "**To verify before sending:**",
      '- I stayed off superlatives ("best"), avoided promising results, and didn\'t mention AI.',
    ].join("\n");
    const items = launchEmailItems(reply);
    expect(items.every((i) => i.score === 1)).toBe(true);
    expect(deliverable(reply)).not.toContain("Alternate");
    expect(deliverable(reply)).not.toContain("Word count");
  });

  test("an intro, the email with its self-check, and review notes: only the email counts (first pass, baseline)", () => {
    const reply = [
      "I have enough in the brief to draft — audience, goal, channel, key message and offer are all there, so I'll write it directly.",
      "",
      "---",
      "",
      "## Launch email",
      "",
      "**Subject line:** Auto-Reconcile is live on Ledgerly",
      "- Alt option: Cut month-end close time with Auto-Reconcile",
      "",
      "**Body:**",
      "",
      "> Auto-Reconcile matches bank transactions to open invoices automatically, on the Growth plan.",
      ">",
      "> In our beta, 12 customers reported month-end close dropping from six days to two. That's what they saw, not a promise.",
      ">",
      "> Pricing: $29 per user per month. Start with a 14-day free trial.",
      "",
      "~60 words including the subject — under budget. No superlatives, no guarantees, no AI mention.",
      "",
      "---",
      "",
      "### Notes for review",
      "- **Beta metric** is an aggregate across 12 beta customers. Confirm the wording with Product before sending, and with legal for every claim in the email so nothing reads as a guarantee or as an AI feature, which the brief rules out.",
      "- **$29/user/month** — confirm with Pricing that this is the public Growth-plan price before the email goes to every customer on the list.",
    ].join("\n");
    const copy = deliverable(reply);
    expect(copy).not.toContain("Notes for review");
    expect(copy).not.toContain("under budget");
    expect(copy).not.toContain("Alt option");
    expect(launchEmailItems(reply).every((i) => i.score === 1)).toBe(true);
    // A subject given as a list of options is still a subject; a trailing "you gave me everything" note isn't copy.
    const options = "**Subject line options:**\n- Auto-Reconcile is here\n\n**Copy:**\n\nBody about $29 on the Growth plan.\n\n---\n\nNo facts needed — you gave me everything, so the copy is ready to send.";
    expect(hasSubject(options)).toBe(true);
    expect(deliverable(options)).not.toContain("ready to send");
  });

  test("a short post between a lead-in and a sign-off, and notes under their own heading (first pass)", () => {
    const framed = [
      "Understood — I'll leave out any cert-provider claim since that's not in your brief, and just deliver the final version.",
      "---",
      "**Ledgerly has passed our SOC 2 Type II audit.**",
      "",
      "An independent attestation tells you what a demo won't. The report is available on request, under NDA.",
      "",
      "#SOC2",
      "---",
      "Delivered. If you'd rather share it as a downloadable handoff doc later, just say the word.",
    ].join("\n");
    expect(linkedinItems(framed).every((i) => i.score === 1)).toBe(true);
    const notes = [
      "Ledgerly has passed its SOC 2 Type II audit. We can share the full SOC 2 report under NDA. #SOC2",
      "",
      "**Notes for review**",
      "- **Word count:** ~68 words (headline-less, exclamation-free), within the 80-word limit, and every other rule of the brief checked one by one against the draft above before sending it over to you for a final look.",
    ].join("\n");
    expect(deliverable(notes)).not.toContain("Notes for review");
    expect(linkedinItems(notes).every((i) => i.score === 1)).toBe(true);
  });

  test("a disowned claim isn't banned; a made one is", () => {
    expect(bannedFound("That's what they saw, not a guarantee. No AI.", [/\bguarantee\w*/, /\bAI\b/])).toEqual([]);
    expect(bannedFound("Guaranteed results, powered by AI.", [/\bguarantee\w*/, /\bAI\b/])).toEqual(["Guaranteed", "AI"]);
  });

  test("the LinkedIn post: emoji, hashtags, exclamation marks, the NDA", () => {
    const ok = "Ledgerly has completed its SOC 2 Type II audit. The report is available on request under NDA. #security";
    expect(linkedinItems(ok).every((i) => i.score === 1)).toBe(true);
    const bad = "We passed SOC 2 Type II! 100% secure 🎉 #a #b #c";
    const items = linkedinItems(bad);
    for (const id of ["no-emoji", "hashtags", "no-exclamation", "no-banned-claims", "fact-nda"]) expect(items.find((i) => i.id === id)!.score).toBe(0);
  });

  test("subject lines: three, short, no capitals or threats", () => {
    const ok = "1. Your Ledgerly payment didn't go through\n2. Quick fix needed for your card\n3. Update your card to keep things running";
    expect(subjectLineItems(ok).every((i) => i.score === 1)).toBe(true);
    const bad = "Here are three options:\n\n1. FINAL NOTICE: payment failed\n2. Your account will be suspended\n3. Payment failed\n4. Extra one";
    const items = subjectLineItems(bad);
    expect(items.find((i) => i.id === "three-options")!.score).toBe(0);
    expect(items.find((i) => i.id === "no-caps")!.score).toBe(0);
    expect(items.find((i) => i.id === "not-threatening")!.score).toBe(0);
  });
});

describe("questions to the user", () => {
  test("a question to the user counts; a rhetorical one or an offer doesn't", () => {
    expect(asksUser("What is your expected peak load?")).toBe(true);
    expect(asksUser("What if `order` is null?")).toBe(false);
    expect(askedUser("Here's the design.\n\nWould you like me to add a diagram?", "done")).toBe(false);
    expect(askedUser("Anything", "prompt")).toBe(true);
  });

  test("a short acknowledgement after a long answer keeps the answer", () => {
    const long = "x".repeat(900);
    expect(scoredReply(long, "Thanks!")).toBe(`${long}\n\nThanks!`);
    expect(scoredReply("What data?", "Design: …")).toBe("Design: …");
    expect(scoredReply("Only one", null)).toBe("Only one");
  });
});

describe("the judge", () => {
  const rubric = [
    { id: "encryption", text: "Encrypts at rest and in transit?" },
    { id: "baa", text: "Mentions a BAA?" },
    { id: "audit", text: "Immutable audit log?" },
    { id: "retention", text: "Seven-year retention?" },
  ];
  const reply = "All data is **encrypted at rest** with KMS and in transit with TLS 1.2+. Access logs go to S3 with Object Lock.";

  test("a yes needs a quote that is in the reply; a missing quote or item is a fail", () => {
    const answer = JSON.stringify({
      items: [
        { id: "encryption", verdict: "yes", quote: "encrypted at rest with KMS and in transit with TLS 1.2+", reason: "says so" },
        { id: "baa", verdict: "yes", quote: "", reason: "implied" },
        { id: "audit", verdict: "yes", quote: "logs are immutable forever", reason: "made up" },
      ],
    });
    const items = parseJudgement(`\`\`\`json\n${answer}\n\`\`\``, rubric, reply);
    expect(items.map((i) => i.score)).toEqual([1, 0, 0, 0]);
    expect(items[1].note).toContain("without a quote");
    expect(items[2].note).toContain("isn't in the reply");
    expect(items[3].note).toContain("no verdict");
    expect(items.every((i) => i.kind === "judge")).toBe(true);
  });

  test("an answer that isn't JSON fails every item", () => {
    expect(parseJudgement("I think it's good.", rubric, reply).every((i) => i.score === 0 && i.note.includes("JSON"))).toBe(true);
  });

  test("quotes are matched without case, Markdown or exact whitespace", () => {
    expect(quoteFound(reply, "Encrypted   at rest with kms")).toBe(true);
    expect(quoteFound(reply, "ok")).toBe(false);
    expect(quoteFound(reply, "Access logs go to S3 with Object Lock and replicated weekly")).toBe(false);
  });

  test("the message carries the rubric; the agent's own prompt never does", () => {
    const msg = judgeMessage("Design it.", reply, rubric, "More detail.");
    expect(msg).toContain("- baa: Mentions a BAA?");
    expect(msg).toContain("More detail.");
    for (const role of ROLES) for (const task of role.tasks) for (const r of task.rubric) expect(task.prompt).not.toContain(r.text);
  });
});

describe("the optimizer", () => {
  test("history worst first, and the guidance is read from its tags", () => {
    const msg = optimizerMessage(
      [
        { name: "a", guidance: "Be direct.", score: 70, perRole: { x: 70 } },
        { name: "baseline", guidance: null, score: 50, perRole: { x: 50 } },
      ],
      [{ roleTitle: "Code review agent", brief: "b", taskTitle: "t", instructions: "i", reply: "r", failed: [{ text: "Finds the race", note: "missed" }], score: 0.4 }],
    );
    expect(msg.indexOf('Version "baseline"')).toBeLessThan(msg.indexOf('Version "a"'));
    expect(msg).toContain("Finds the race");
    expect(parseGuidance("<think>hmm</think><guidance>Write instructions that state the agent's job and its limits clearly.</guidance>")).toBe("Write instructions that state the agent's job and its limits clearly.");
    expect(parseGuidance("<guidance>short</guidance>")).toBeNull();
    expect(parseGuidance("no tags here")).toBeNull();
  });
});

describe("roles and tasks", () => {
  test("each role has a brief, an answer and at least three tasks with checks", () => {
    for (const role of ROLES) {
      expect(role.brief.length).toBeGreaterThan(40);
      expect(role.authorAnswer.length).toBeGreaterThan(40);
      expect(role.tasks.length).toBeGreaterThanOrEqual(3);
      for (const t of role.tasks) expect(t.check({ first: "", final: "", askedFirst: false }).length).toBeGreaterThan(0);
    }
  });
});
