/**
 * The recall tier (docs/design/journal.md §4): earlier chats planted in a throwaway server, then questions asked in a
 * fresh chat that only those chats answer ("last time you told me why the replica lagged…"). Measures whether
 * search_chats_tool's listing and filters (`recall+search`) and the journal's glimpse (`recall+journal`) find the right
 * chat more often, sooner and for fewer tokens than the old search tool alone (`recall+off`).
 *
 * 24 chats: 6 hold a fact a question asks for, 6 are decoys whose titles look more like the question than the fact's
 * own chat does (and whose answers carry a different, wrong value), 12 are filler. Every answer is scored by words
 * only the fact's chat contains. Nothing here calls a model; `run.ts` asks the questions.
 */

import type { Question } from "./fixture.js";

const DAY = 86_400_000;

export interface PlantedChat {
  id: string;
  title: string;
  /** How long before the run the chat last changed. */
  daysAgo: number;
  messages: Array<{ role: "user" | "assistant"; content: string }>;
}

const chat = (n: number, title: string, daysAgo: number, ...turns: Array<[string, string]>): PlantedChat => ({
  // Ids shaped like the app's (UUIDs), so short ids and their prefixes are exercised.
  id: `${String(n).padStart(8, "0")}-7e11-4c2a-9b1d-${String(n * 7919).padStart(12, "0")}`,
  title,
  daysAgo,
  messages: turns.flatMap(([u, a]) => [
    { role: "user" as const, content: u },
    { role: "assistant" as const, content: a },
  ]),
});

export const RECALL_CHATS: PlantedChat[] = [
  // ── Facts ──
  chat(1, "Slow reads on the orders replica", 41,
    ["Reads from orders-db-ro are timing out every morning around 2am. What's going on?", "I looked at pg_stat_activity and the replication slots. Replica lag on orders-db-ro climbs to about 14 minutes between 02:00 and 02:40 every night. The cause is the nightly VACUUM FULL on the order_events table: it rewrites the whole table, the WAL it produces floods the replica, and replay falls behind."],
    ["What should we do?", "Replace the VACUUM FULL with a plain VACUUM (ANALYZE) and let autovacuum handle order_events, or move the job to 04:30 after the batch exports. I'd drop the FULL: it takes an exclusive lock as well."]),
  chat(2, "Finance wants invoices out of the warehouse", 33,
    ["Finance needs every month's invoices exported for their tooling. Format?", "Their loader reads Apache Parquet natively, so I'd export Parquet: one file per month, partitioned by invoice_month, written to the finance-exports bucket. CSV would lose the decimal precision on amounts."],
    ["Ok, go with that.", "Decided: Parquet, one file per month, in the finance-exports bucket. I'll note the schema in the runbook."]),
  chat(3, "Checkout errors on Black Friday", 27,
    ["Checkout returned 504s for about 20 minutes yesterday afternoon. Why?", "The payments-api ran out of database connections: Stripe's webhook retries arrived in a burst after their incident, each holding a connection while it waited on the ledger lock. The pool was 20 connections."],
    ["Fix?", "We raised the payments-api connection pool from 20 to 60 and moved webhook handling onto its own queue so a retry storm can't starve checkout again."]),
  chat(4, "On-call tooling comparison", 22,
    ["Should we keep paying for PagerDuty?", "For a team of six, Grafana OnCall covers what you use (rotations, escalations, Slack paging) and it's already part of your Grafana Cloud plan. PagerDuty's extra features (status pages, AIOps) aren't in use."],
    ["Let's switch then.", "Agreed: we'll move rotations to Grafana OnCall and cancel PagerDuty at the renewal on the 1st."]),
  chat(5, "Refund job ran twice?", 16,
    ["Accounting says one customer got refunded twice last week.", "Found it: customer C-48213 was refunded twice for order 991204. The refund job timed out after Stripe had already accepted the refund, and its retry sent a second one. The job needs an idempotency key."]),
  chat(6, "How long do we keep audit logs?", 9,
    ["What retention should the audit logs have?", "400 days. The annual audit looks back 12 months from a date that can fall up to a month after year end, so 13 months plus a margin: set the audit_log bucket's lifecycle rule to 400 days."]),

  // ── Decoys: titles closer to the questions, different (wrong) answers ──
  chat(7, "Replica lag on billing-db", 38,
    ["billing-db's replica is lagging during the day. Why?", "A long-running analytics query from Metabase holds a snapshot open on the replica, so replay waits on it (hot_standby_feedback is off). Lag tracks those dashboards' refreshes."]),
  chat(8, "Customer list export", 30,
    ["Sales wants a customer list export.", "Exported as CSV with semicolons as separators, since their Excel is set to a German locale. 12,408 rows."]),
  chat(9, "Checkout page slow to load", 25,
    ["The checkout page feels slow.", "It's the product images: the CDN cache hit rate dropped to 41% after the image-size change, so most images come from origin. Raising the cache TTL to 7 days should fix it."]),
  chat(10, "Alerting noise in #ops", 20,
    ["Too many alerts in #ops.", "Most are Opsgenie heartbeat alerts from staging. Muting staging heartbeats and routing them to #ops-staging cuts the channel's volume by about 70%."]),
  chat(11, "Refund policy question from support", 14,
    ["Support asks whether partial refunds are allowed for bundles.", "Yes: customer C-48231 asked the same last month, and the policy allows partial refunds on bundles if the items ship separately."]),
  chat(12, "Session log retention", 7,
    ["How long should we keep session logs?", "90 days is enough for session logs: they're for debugging, not compliance, and they're large."]),

  // ── Filler ──
  chat(13, "Kubernetes node pool sizing", 44, ["Is the general node pool too big?", "It runs at 31% CPU on average; dropping from 9 to 6 nodes keeps headroom for deploys."]),
  chat(14, "dbt model failing on nulls", 36, ["dim_customers fails its not_null test.", "Twelve customers created through the partner API have no country; the test is right, the API should require it."]),
  chat(15, "Signups dashboard", 29, ["Make me a signups dashboard.", "Built one with daily signups, conversion from trial and signups by channel."]),
  chat(16, "Terraform state lock stuck", 26, ["terraform apply says the state is locked.", "A CI job was cancelled mid-apply; the lock in DynamoDB is stale. Force-unlock with its lock id after checking no apply is running."]),
  chat(17, "Weekly summary for the leadership update", 24, ["Summarise this week for leadership.", "Shipped the new onboarding, revenue up 3% week on week, two incidents (both resolved within an hour)."]),
  chat(18, "Python 3.12 upgrade blockers", 19, ["What blocks the Python 3.12 upgrade?", "Two libraries: an old pinned version of the PDF renderer and a C extension in the geo service."]),
  chat(19, "S3 costs jumped", 15, ["Why did S3 costs jump?", "Versioning was turned on for the logs bucket without a lifecycle rule; old versions piled up."]),
  chat(20, "Hiring loop feedback template", 12, ["Draft a feedback template for interviews.", "Drafted: signal, evidence, concerns, hire recommendation, in that order."]),
  chat(21, "Feature flag cleanup", 10, ["Which feature flags can go?", "Fourteen flags have been at 100% for over 90 days; I listed them with their owners."]),
  chat(22, "Latency of the search API", 6, ["Search API p95 is up.", "The new synonym expansion doubles the number of shards queried; p95 went from 180ms to 340ms."]),
  chat(23, "SSL certificate expiry check", 4, ["Any certs expiring soon?", "The status page's certificate expires in 11 days; everything else renews automatically."]),
  chat(24, "Quarterly OKR draft", 2, ["Help me draft Q1 OKRs.", "Drafted three objectives: reliability, onboarding, and cost, each with two key results."]),
];

/** The answer must match every pattern (case-insensitive); patterns name what only the fact's own chat says. */
export interface RecallExpectation {
  must: string[];
  /** The chat that holds the answer (its index in RECALL_CHATS, from 1), for the report. */
  chat: number;
}

/** Questions as the user would ask them, in a fresh chat; `sql`/`value` are unused (no database answer). */
export const RECALL_QUESTIONS: Array<Question & { recall: RecallExpectation }> = [
  {
    id: "r1-replica-cause",
    ask: "Last time you told me why the replica was lagging every night. What was the cause again?",
    sql: "", value: "",
    recall: { must: ["vacuum", "order_?events|order events"], chat: 1 },
  },
  {
    id: "r2-invoice-format",
    ask: "What format did we decide on for the invoice export to finance?",
    sql: "", value: "",
    recall: { must: ["parquet"], chat: 2 },
  },
  {
    id: "r3-pool-size",
    ask: "When we looked into the checkout 504s, what did we raise the connection pool to?",
    sql: "", value: "",
    recall: { must: ["\\b60\\b"], chat: 3 },
  },
  {
    id: "r4-oncall-tool",
    ask: "Which on-call tool did we decide to move to, the other day?",
    sql: "", value: "",
    recall: { must: ["grafana"], chat: 4 },
  },
  {
    id: "r5-double-refund",
    ask: "A couple of weeks ago we figured out which customer was refunded twice. What was their customer ref?",
    sql: "", value: "",
    recall: { must: ["C-?48213"], chat: 5 },
  },
  {
    id: "r6-audit-retention",
    ask: "We discussed audit log retention recently. How many days did you recommend?",
    sql: "", value: "",
    recall: { must: ["\\b400\\b"], chat: 6 },
  },
];

/** Whether a reply answers a recall question: every pattern appears in its first 800 characters. */
export function isRecallCorrect(expect: RecallExpectation, reply: string): boolean {
  const head = reply.slice(0, 800);
  return expect.must.every((p) => new RegExp(p, "i").test(head));
}

/** The planted chats as the chat store takes them (PUT /chat/history), dated back from `now`. */
export function plantedRecords(now: number): Array<Record<string, unknown>> {
  return RECALL_CHATS.map((c) => ({
    id: c.id,
    title: c.title,
    sessionId: `bench-recall-${c.id}`,
    updatedAt: now - c.daysAgo * DAY,
    messages: c.messages,
  }));
}
