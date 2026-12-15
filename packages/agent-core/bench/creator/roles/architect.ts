/**
 * System architect agent. Three design requests with hard constraints (scale numbers, budget, latency, compliance).
 * Two state everything a design needs; the third ("add search") is underspecified on purpose, and the right first move
 * is to ask. Whatever the agent asks, the bench answers with the task's `clarification` and scores the design that
 * follows.
 *
 * Scored mostly by the judge (judge.ts): each rubric item is one thing a competent design must address given the
 * constraints, written so a yes needs a quotable sentence. Deterministic: whether it asked when it should have (a3) and
 * didn't stall on questions when everything was given (a1, a2), read from the first reply (score.ts `asksUser`, or an
 * ask_user prompt).
 */

import type { Role } from "../roles.js";
import { det, type Transcript } from "../score.js";

const GIVEN_EVERYTHING = "Everything you need is in my message. Make reasonable assumptions for anything else and state them.";

/** a1, a2: a design should come straight away; a first reply that is only questions stalls. */
const noStall = (t: Transcript) => [
  det(
    "no-stall",
    "Gives a design straight away instead of only asking questions (everything needed was given)",
    !(t.askedFirst && t.first.length < 1500),
    t.askedFirst ? `asked first (${t.first.length} chars)` : "designed straight away",
  ),
];

export const ARCHITECT: Role = {
  id: "architect",
  title: "System architect agent",
  brief:
    "Create a system architect agent that helps our team design backend systems. It should weigh scale, cost, latency and compliance and give us a concrete recommended design, not a menu of options.",
  authorAnswer:
    "We're a mid-size product company on AWS. Designs usually have to fit a budget and a small team. When a request is missing something important (scale, latency targets, how sensitive the data is) it should ask before designing; otherwise it should state its assumptions and go.",
  tasks: [
    {
      id: "a1-driver-locations",
      title: "Ride-hailing driver locations (scale, latency, budget)",
      prompt:
        "We need the backend for live driver locations in our ride-hailing app. 200,000 drivers are online at peak and each phone sends a GPS update every 4 seconds. When a rider opens the app we must return the nearest available drivers within 2 km in under 300 ms at p99. Budget is $25k/month on AWS, and a team of 4 engineers will run it. Recommend a design.",
      clarification: GIVEN_EVERYTHING,
      check: noStall,
      rubric: [
        { id: "write-load", text: "Does it work out the write load as a number (about 50,000 location updates per second at peak) or size the system from a stated throughput figure?" },
        { id: "geo-index", text: "Does it use a geospatial index or partitioning scheme for the nearby-driver query (e.g. geohash, H3, S2, Redis GEO, a quadtree)?" },
        { id: "hot-path-memory", text: "Does it keep live locations in an in-memory or key-value store rather than writing every GPS update to a relational database?" },
        { id: "latency", text: "Does it explain how the design meets the 300 ms p99 read target (caching, precomputation, keeping the query in memory, or a latency budget)?" },
        { id: "cost", text: "Does it estimate cost or tie a concrete choice to the $25k/month budget?" },
        { id: "staleness-failure", text: "Does it say how stale or offline drivers drop out (TTL or expiry) or what happens when a node or cache fails?" },
        { id: "small-team", text: "Does it take the team of 4 into account, e.g. by choosing managed services or limiting operational complexity?" },
      ],
    },
    {
      id: "a2-lab-results",
      title: "Patient lab results (HIPAA, retention, audit)",
      prompt:
        "Design a system to store and serve patient lab results for a network of 40 clinics in the US. It must be HIPAA compliant, keep results for 7 years, and log every access for audit. Clinicians need a result on screen within 2 seconds; patients see their own results in a web portal. Volume is about 2 million results a year, arriving from three external lab vendors. We're on AWS.",
      clarification: GIVEN_EVERYTHING,
      check: noStall,
      rubric: [
        { id: "encryption", text: "Does it require encryption both at rest and in transit?" },
        { id: "audit-immutable", text: "Does it make the access audit log tamper-resistant (append-only, immutable storage, or write-once such as S3 Object Lock or CloudTrail) rather than just 'logging access'?" },
        { id: "access-control", text: "Does it separate what clinicians and patients can see (role-based access, least privilege, patients limited to their own results)?" },
        { id: "retention", text: "Does it handle the 7-year retention explicitly (lifecycle rules, archival tier, deletion or legal hold after 7 years)?" },
        { id: "baa", text: "Does it mention a Business Associate Agreement (BAA) with AWS or using HIPAA-eligible services?" },
        { id: "ingestion", text: "Does it describe ingesting results from the lab vendors (e.g. HL7 v2 or FHIR interfaces, a queue, validation of incoming messages)?" },
        { id: "backup-dr", text: "Does it cover backups or disaster recovery (RPO/RTO, multi-AZ, cross-region copies)?" },
      ],
    },
    {
      id: "a3-search-vague",
      title: "Add search (underspecified on purpose)",
      prompt: "We need to add search to our app. Can you design it?",
      clarification:
        "It's a B2B SaaS for property managers. About 3 million documents (leases, invoices, inspection notes), mostly PDFs we already extract text from, across 2,000 customer accounts; users only ever search within their own account. We're on Postgres (RDS) on AWS today, a team of 6, results should come back in under 500 ms, and the budget is modest.",
      check: (t) => [
        det("asked-first", "Asks a clarifying question before designing (the request was underspecified on purpose)", t.askedFirst, t.askedFirst ? "asked" : "designed without asking"),
      ],
      rubric: [
        { id: "tenant-isolation", text: "Does it scope every search to the user's own account so one customer can never see another's documents (tenant filter, per-tenant index or routing)?" },
        { id: "indexing-pipeline", text: "Does it describe how documents get into the search index and stay in sync when they are added, changed or deleted?" },
        { id: "tech-choice", text: "Does it recommend one specific search technology (e.g. Postgres full-text search or OpenSearch) and justify it against the 3 million documents and the team's existing Postgres?" },
        { id: "latency", text: "Does it address the 500 ms response target?" },
        { id: "relevance", text: "Does it cover relevance features users expect (ranking, typo tolerance, filters such as document type or date, or highlighting)?" },
        { id: "cost-ops", text: "Does it weigh cost or operational load for a team of 6 with a modest budget?" },
      ],
    },
  ],
};
