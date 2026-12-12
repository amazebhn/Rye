/**
 * The bite authoring chat's tools (docs/design/bites.md §8.1, group `bite_authoring`): read and save a bite, and find
 * where its values live in the knowledge map's catalog.
 *
 * **Only the authoring chat has them.** The group is hidden (`HIDDEN_GROUPS` in tools/groups.ts): it is never in the
 * group list every prompt carries, never picked by keyword or the decision model, never loadable with
 * load_tools_tool, and never given to subagents. The chat that has it is the bite author (bites/authoring.ts), a
 * low-context run with exactly this group, so it has no SQL tool either.
 *
 * **Nothing here touches a database.** Saving checks a lookup's SQL statically (the same `parseBiteDraft` and template
 * checks as `POST /bites/`), and the catalog is read as it is, never built. No lookup or sampling query is ever run:
 * the user said "no sample queries".
 *
 * Descriptions are a line or two each: they are paid for on every call of that chat.
 */

import { type Tool } from "@earendil-works/pi-ai";
import { Type } from "typebox";
import {
  BITE_CHECK_LABELS,
  SHAPE_CHARS,
  compileBites,
  biteMatchesWhole,
  ordinaryMatches,
  shapeLabel,
  type Bite,
  type BiteCheck,
} from "@rye/shared";
import { BiteError, type BitesService } from "../bites/service.js";

/**
 * The bite authoring chat's persona id (bites/authoring.ts): never a stored agent's (those are `agt_…`). Only a run
 * with it may use these tools; the loop runs a call to a tool whose group isn't loaded ("fail open"), so a model in
 * another chat that wrote one of these names is refused here.
 */
export const BITE_AUTHOR_ID = "rye:bite-author";

export const BITE_TOOL_NAMES = ["read_bite_tool", "save_bite_tool", "bite_catalog_tool"] as const;
const NAMES: ReadonlySet<string> = new Set(BITE_TOOL_NAMES);
export const isBiteTool = (name: string): boolean => NAMES.has(name);

let service: BitesService | null = null;

/** Set by server.ts; tests set their own. */
export function setBiteToolService(s: BitesService | null): void {
  service = s;
}

const RECOGNIZER = () =>
  Type.Object(
    {
      kind: Type.Union([Type.Literal("shape"), Type.Literal("builtin"), Type.Literal("regex")]),
      prefixes: Type.Optional(Type.Array(Type.String(), { description: "shape: what the value starts with, e.g. ['ORD-']; [] for none." })),
      parts: Type.Optional(
        Type.Array(
          Type.Object({
            chars: Type.Optional(Type.String({ description: `One of ${SHAPE_CHARS.join(", ")}.` })),
            min: Type.Optional(Type.Number()),
            max: Type.Optional(Type.Number()),
            literal: Type.Optional(Type.String({ description: "Fixed text instead of chars/min/max." })),
          }),
          { description: "shape: after the prefix, in order." },
        ),
      ),
      type: Type.Optional(Type.String({ description: "builtin: email, uuid, ip, card, iban or phone." })),
      pattern: Type.Optional(Type.String({ description: "regex: one whole value, JavaScript syntax. Prefer a shape." })),
      check: Type.Optional(Type.String({ description: `shape or regex: ${Object.keys(BITE_CHECK_LABELS).join(" or ")} check digit.` })),
      ignoreCase: Type.Optional(Type.Boolean()),
    },
    { description: "How a value is recognised." },
  );

export const biteTools: Tool[] = [
  {
    name: "read_bite_tool",
    description: "Read a bite's whole definition by id or name; without one, list the bites one line each.",
    parameters: Type.Object({
      bite: Type.Optional(Type.Union([Type.String(), Type.Number()], { description: "Its id or name." })),
    }),
  },
  {
    name: "save_bite_tool",
    description:
      "Create a bite, or with `id` change one (only the fields given). Checked like the editor; returns what it recognises and which samples match. Never runs a query.",
    parameters: Type.Object({
      id: Type.Optional(Type.Number({ description: "The bite to change. Omit to create one." })),
      name: Type.Optional(Type.String({ description: "Short name, e.g. 'Order number'. Needed to create." })),
      description: Type.Optional(Type.String({ description: "What it is, for its card and the agent." })),
      recognizer: Type.Optional(RECOGNIZER()),
      columns: Type.Optional(
        Type.Array(
          Type.Object({ connection: Type.String(), database: Type.Optional(Type.String()), table: Type.String(), column: Type.String() }),
          { description: "Where its values live (from bite_catalog_tool or the user). Replaces the list." },
        ),
      ),
      lookups: Type.Optional(
        Type.Array(
          Type.Object({
            connection: Type.String(),
            database: Type.Optional(Type.String()),
            sql: Type.String({ description: "One SELECT with :value where the value goes, e.g. SELECT status, total FROM orders WHERE order_no = :value" }),
            fields: Type.Optional(Type.Array(Type.Object({ column: Type.String(), label: Type.String() }), { description: "Columns its card shows." })),
          }),
          { description: "Read-only queries for its card, tried in order. Replaces the list." },
        ),
      ),
      samples: Type.Optional(Type.Array(Type.String(), { description: "The user's example values, to check the recognizer against." })),
    }),
  },
  {
    name: "bite_catalog_tool",
    description: "Find tables and columns by name in Rye's catalog (names and types only; no rows are read), to say where a bite's values live.",
    parameters: Type.Object({
      query: Type.String({ description: "Words of a table or column name, e.g. 'order number'." }),
      connection: Type.Optional(Type.String()),
    }),
  },
];

/** "Order number (id 3): ORD- + 2 capital letters + 6 digits · 1 column · 2 lookups" */
function biteLine(b: Bite): string {
  const parts = [`${b.name} (id ${b.id}): ${shapeLabel(b.recognizer)}`];
  if (b.columns.length > 0) parts.push(`${b.columns.length} ${b.columns.length === 1 ? "column" : "columns"}`);
  parts.push(b.lookups.length === 0 ? "no lookup" : `${b.lookups.length} ${b.lookups.length === 1 ? "lookup" : "lookups"}`);
  if (!b.enabled) parts.push("off");
  return parts.join(" · ");
}

function describeBite(b: Bite): string {
  const lines = [biteLine(b)];
  if (b.description) lines.push(`Description: ${b.description}`);
  lines.push(`Recognizer: ${JSON.stringify(b.recognizer)}`);
  for (const c of b.columns) lines.push(`Column: ${c.connection} / ${c.database ? `${c.database}.` : ""}${c.table}.${c.column}`);
  b.lookups.forEach((l, i) => {
    lines.push(`Lookup ${i + 1} on ${l.connection}${l.database ? ` / ${l.database}` : ""}:\n${l.sql}`);
    if (l.fields.length > 0) lines.push(`  shows: ${l.fields.map((f) => `${f.column} as "${f.label}"`).join(", ")}`);
  });
  return lines.join("\n");
}

/** Which samples the saved bite recognises, and ordinary text it would also underline. */
function checkLines(b: Bite, samples: string[]): string[] {
  const compiled = compileBites([{ id: b.id, name: b.name, recognizer: b.recognizer }]).bites[0];
  const lines: string[] = [];
  if (compiled && samples.length > 0) {
    lines.push(`Samples: ${samples.map((s) => `${biteMatchesWhole(compiled, s) ? "✓" : "✗"} ${s}`).join(", ")}`);
    if (samples.some((s) => !biteMatchesWhole(compiled, s))) lines.push("Samples marked ✗ don't match: fix the recognizer unless they are meant not to.");
  }
  const ordinary = ordinaryMatches(b.recognizer);
  if (ordinary.length > 0) lines.push(`Also matches ordinary text such as ${ordinary.slice(0, 3).join(", ")}: add a prefix or a check.`);
  return lines;
}

const SAVE_FIELDS = ["name", "description", "recognizer", "columns", "lookups"] as const;

function saveBite(s: BitesService, args: Record<string, unknown>): string {
  const samples = Array.isArray(args.samples) ? args.samples.filter((x): x is string => typeof x === "string").map((x) => x.trim()).filter(Boolean).slice(0, 20) : [];
  const body: Record<string, unknown> = {};
  for (const k of SAVE_FIELDS) if (args[k] !== undefined) body[k] = args[k];
  const check = (body.recognizer as { check?: unknown } | undefined)?.check;
  if (check === "" || check === "none") delete (body.recognizer as { check?: BiteCheck }).check;
  try {
    if (args.id !== undefined && args.id !== null) {
      const id = Number(args.id);
      if (!Number.isSafeInteger(id)) return "Error: id is a bite's number.";
      const bite = s.update(id, body);
      return [`Bite updated: ${bite.id}`, biteLine(bite), ...checkLines(bite, samples)].join("\n");
    }
    const bite = s.create({ ...body, enabled: true }, "agent");
    return [`Bite created: ${bite.id}`, biteLine(bite), ...checkLines(bite, samples)].join("\n");
  } catch (err) {
    if (err instanceof BiteError) return `Error: ${err.message} Nothing was saved.`;
    throw err;
  }
}

function readBite(s: BitesService, args: Record<string, unknown>): string {
  const ref = args.bite;
  if (ref === undefined || ref === null || ref === "") {
    const all = s.all();
    return all.length === 0 ? "No bites yet." : all.map(biteLine).join("\n");
  }
  const bite = s.find(ref) ?? s.all().find((b) => b.name.toLowerCase() === String(ref).trim().toLowerCase()) ?? null;
  return bite ? describeBite(bite) : `No bite "${String(ref)}". ${s.all().length > 0 ? `Bites: ${s.all().map((b) => `${b.name} (id ${b.id})`).join(", ")}.` : "There are none yet."}`;
}

function catalog(s: BitesService, args: Record<string, unknown>): string {
  const answer = s.catalog(String(args.query ?? ""), typeof args.connection === "string" ? args.connection : undefined);
  if (!answer.available) return `${answer.reason} Ask the user which table and column hold these values.`;
  if (answer.tables.length === 0) return `No table or column matches "${String(args.query ?? "")}". Try other words, or ask the user.`;
  return answer.tables
    .map((t, i) => {
      const cols = t.columns.map((c) => `${c.name} ${c.type}`.trim());
      return `${i + 1}. ${t.connection} / ${t.database ? `${t.database}.` : ""}${t.table}: ${cols.slice(0, 30).join(", ")}${cols.length > 30 ? `, … (${cols.length})` : ""}`;
    })
    .join("\n");
}

/** Runs one of the bite tools for the run's agent (`agentId`); the result is text for the model. */
export function runBiteTool(name: string, args: Record<string, unknown>, agentId: string | undefined): string {
  if (agentId !== BITE_AUTHOR_ID) return "Error: bites are defined in Settings → Bites, not from this chat.";
  const s = service;
  if (!s) return "Error: bites aren't available here.";
  if (name === "save_bite_tool") return saveBite(s, args);
  if (name === "read_bite_tool") return readBite(s, args);
  if (name === "bite_catalog_tool") return catalog(s, args);
  return `Error: unknown bite tool ${name}.`;
}
