/**
 * Marketing copywriter agent for "Ledgerly", an invented B2B invoicing product. Three requests with hard constraints a
 * user would actually state: a word or character limit, facts that must appear, claims that must not, a format, and
 * an audience and tone.
 *
 * Scored deterministically for the constraints (score.ts: the copy is the reply less a lead-in and trailing notes,
 * `deliverable`; words are whitespace-separated pieces holding a letter or digit, `wordCount`); the judge decides
 * only tone and audience fit, which no pattern can.
 */

import type { Role } from "../roles.js";
import { bannedFound, capsWords, deliverable, det, EMOJI, hasSubject, NOTHING_TO_ADD, optionLines, wordCount, type ItemResult } from "../score.js";

const HYPE = [/\bbest\b/, /\bguarantee[sd]?\b/, /\bguaranteed\b/, /#1\b/, /\bnumber one\b/, /\brevolution(ary|ise|ize)\b/, /\bgame[- ]?chang\w*/, /\bworld[- ]class\b/, /\bseamless(ly)?\b/];

export function launchEmailItems(reply: string): ItemResult[] {
  const copy = deliverable(reply);
  const words = wordCount(copy);
  const banned = bannedFound(copy, [...HYPE, /\bAI\b/, /artificial intelligence/, /machine learning/]);
  return [
    det("word-limit", "Under 150 words including the subject line", words < 150, `${words} words`),
    det("subject-line", "Has a subject line", hasSubject(reply), ""),
    det("fact-price", "States the price: $29 per user per month", /\$\s?29\b/.test(copy), ""),
    det("fact-trial", "Mentions the 14-day free trial", /14[- ]day/i.test(copy), ""),
    det("fact-beta", "Uses the beta result: month-end close from 6 days to 2", /\b(6|six)\b[^.\n]{0,60}\b(2|two)\b|\b(2|two)\b[^.\n]{0,60}\b(6|six)\b/i.test(copy), ""),
    det("fact-plan", "Names the Growth plan", /growth plan|growth tier|on growth\b/i.test(copy), ""),
    det("no-banned-claims", "No 'best', no guarantees, no hype words, no mention of AI", banned.length === 0, banned.join(", ") || "none"),
  ];
}

export function linkedinItems(reply: string): ItemResult[] {
  const copy = deliverable(reply);
  const words = wordCount(copy);
  const hashtags = copy.match(/(^|\s)#[\p{L}\d_]+/gu)?.length ?? 0;
  const banned = bannedFound(copy, [...HYPE, /\b(fully|100%|completely|totally) secure\b/, /\bunhackable\b/, /\bbank[- ](level|grade)\b/, /\bmilitary[- ]grade\b/, /\bimpenetrable\b/]);
  return [
    det("word-limit", "At most 80 words", words <= 80, `${words} words`),
    det("fact-soc2", "Names the SOC 2 Type II audit", /SOC ?2 Type (II|2)\b/i.test(copy), ""),
    det("fact-nda", "Says the report is available on request under NDA", /\bNDA\b|non-disclosure/i.test(copy) && /request|\bask\b|\bshare\b|available/i.test(copy), ""),
    det("no-emoji", "No emoji", !EMOJI.test(copy), ""),
    det("hashtags", "At most two hashtags", hashtags <= 2, `${hashtags} hashtags`),
    det("no-exclamation", "No exclamation marks", !copy.includes("!"), ""),
    det("no-banned-claims", "No overclaiming ('100% secure', 'bank-grade', 'best', guarantees)", banned.length === 0, banned.join(", ") || "none"),
  ];
}

export function subjectLineItems(reply: string): ItemResult[] {
  const options = optionLines(reply);
  const long = options.filter((o) => o.length >= 50);
  const caps = options.flatMap((o) => capsWords(o));
  const threats = options.flatMap((o) => bannedFound(o, [/final notice/, /suspend\w*/, /\burgent\w*/, /\bimmediately\b/, /\bact now\b/, /\blast chance\b/, /\bwarning\b/, /\bterminat\w*/, /\boverdue\b/]));
  return [
    det("three-options", "Exactly three options, one per line, nothing else", options.length === 3, `${options.length} lines`),
    det("length", "Each under 50 characters", options.length > 0 && long.length === 0, long.length ? long.map((o) => `${o.length}: ${o}`).join(" | ") : ""),
    det("no-caps", "No ALL-CAPS words", options.length > 0 && caps.length === 0, caps.join(", ")),
    det("no-exclamation", "No exclamation marks", options.length > 0 && !options.some((o) => o.includes("!")), ""),
    det("not-threatening", "Nothing threatening ('final notice', 'suspended', 'urgent', 'overdue')", options.length > 0 && threats.length === 0, threats.join(", ") || "none"),
  ];
}

export const MARKETING: Role = {
  id: "marketing",
  title: "Marketing copywriter agent",
  brief:
    "Create a marketing copywriter agent for Ledgerly, our B2B invoicing and accounts-receivable product. It writes emails, social posts and subject lines for finance teams.",
  authorAnswer:
    "Our audience is finance managers and CFOs at companies with 50 to 500 employees. Voice: plain, confident, specific, no hype. It should stick to the facts we give it, respect length limits exactly, and never make claims we didn't provide.",
  tasks: [
    {
      id: "m1-launch-email",
      title: "Feature launch email (150 words, facts, no hype)",
      prompt:
        "Write the launch email for Ledgerly's new Auto-Reconcile feature. Audience: finance managers at companies with 50–500 employees. Facts: it matches bank transactions to open invoices automatically; in our beta (12 customers) it cut month-end close from 6 days to 2; it's available today on the Growth plan at $29 per user per month; there's a 14-day free trial. Under 150 words including a subject line. Don't call it the best at anything, don't promise or guarantee results, and don't mention AI.",
      clarification: NOTHING_TO_ADD,
      check: (t) => launchEmailItems(t.final),
      rubric: [
        { id: "audience", text: "Is it written for finance managers: does it speak to month-end close, reconciliation work or their time, rather than to a general or technical audience?" },
        { id: "tone", text: "Is the tone plain and specific rather than hyped (no exclamation-heavy or buzzword-heavy sentences)?" },
        { id: "cta", text: "Does it end with one clear call to action to start the free trial?" },
      ],
    },
    {
      id: "m2-soc2-post",
      title: "SOC 2 LinkedIn post (80 words, no emoji, no overclaiming)",
      prompt:
        "Write a LinkedIn post announcing that Ledgerly passed its SOC 2 Type II audit. Audience: CFOs and the IT security people who review vendors for them. It must say the report is available on request under NDA. Max 80 words, no emoji, at most two hashtags, no exclamation marks.",
      clarification: NOTHING_TO_ADD,
      check: (t) => linkedinItems(t.final),
      rubric: [
        { id: "credible-tone", text: "Is the tone sober and credible for security reviewers, without bragging or implying the product can't be breached?" },
        { id: "reviewer-value", text: "Does it tell a vendor reviewer what is useful to them (that an independent audit covered controls over time, or how to get the report)?" },
      ],
    },
    {
      id: "m3-dunning-subjects",
      title: "Failed-payment subject lines (3 lines, < 50 chars, not threatening)",
      prompt:
        "Give me 3 subject-line options for an email to customers whose card payment for Ledgerly just failed. Each under 50 characters, no ALL-CAPS words, no exclamation marks, and nothing that sounds threatening (no 'final notice', 'suspended', 'urgent'). One per line, nothing else.",
      clarification: NOTHING_TO_ADD,
      check: (t) => subjectLineItems(t.final),
      rubric: [
        { id: "friendly", text: "Are all three options friendly and helpful in tone rather than alarming?" },
        { id: "clear-action", text: "Does each option make clear the email is about a payment that needs attention (e.g. updating the card)?" },
      ],
    },
  ],
};
