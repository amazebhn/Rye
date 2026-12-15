/**
 * The bite tools (docs/design/bites.md): list, read and save bites from any chat (group `bites`), and find where a
 * bite's values live in the knowledge map's catalog (the hidden `bite_authoring` group, the authoring chat's only).
 *
 * **`bites` is an ordinary group**: listed in every prompt, loaded by keyword ("bite", "underline", "lookup card") or
 * with load_tools_tool. So after an investigation the user can say "make order numbers a bite" in the same chat.
 * Saving is for when the user asked (the description says so); every save made by the agent is `source: agent` with
 * the chat's session (`sourceRef` "session:<id>"), which Settings → Bites shows as "Made by Rye in <chat>".
 * A low-context agent has them only when its groups include `bites` (`exactGroups`: the loop runs a call to an
 * unloaded tool, "fail open", which must not hand these to an agent that wasn't given them). Never for subagents.
 *
 * **`bite_catalog_tool` stays the authoring chat's.** An ordinary chat has `find_tables_tool` (group `sql`) and has
 * usually just looked at the table. The authoring chat (bites/authoring.ts) is a low-context run with exactly
 * `bite_authoring` + `bites` and no SQL tool, so the catalog is how it finds columns.
 *
 * **Nothing here touches a database.** Saving checks a lookup's SQL statically (the same `parseBiteDraft` and template
 * checks as `POST /bites/`), and the catalog is read as it is, never built. No lookup or sampling query is ever run:
 * the user said "no sample queries".
 *
 * Descriptions are a line or two each, since they are paid for on every call that has the group; the how-to is
 * `guide_tool("bites")` (tools/guides.ts `BITES_GUIDE`).
 */

import { type Tool } from "@earendil-works/pi-ai";
import { Type } from "typebox";
import { SHAPE_CHARS, compileBites, biteMatchesWhole, ordinaryMatches, shapeLabel, type Bite, type BiteCheck } from "@rye/shared";
import { BiteError, type BitesService } from "../bites/service.js";

/**
 * The bite authoring chat's persona id (bites/authoring.ts): never a stored agent's (those are `agt_…`). Only a run
 * with it may use `bite_catalog_tool`; the loop runs a call to a tool whose group isn't loaded ("fail open"), so a
 * model in another chat that wrote that name is refused here.
 */
export const BITE_AUTHOR_ID = "rye:bite-author";

/** The ordinary group's id (tools/groups.ts) and its tools. */
export const BITES_GROUP = "bites";
export const BITES_GROUP_TOOLS = ["list_bites_tool", "read_bite_tool", "save_bite_tool"] as const;
/** Only the authoring chat's (the hidden group `bite_authoring`). */
export const BITE_AUTHORING_TOOLS = ["bite_catalog_tool"] as const;
export const BITE_TOOL_NAMES = [...BITES_GROUP_TOOLS, ...BITE_AUTHORING_TOOLS] as const;
const NAMES: ReadonlySet<string> = new Set(BITE_TOOL_NAMES);
export const isBiteTool = (name: string): boolean => NAMES.has(name);

let service: BitesService | null = null;

/** Set by server.ts; tests set their own. */
export function setBiteToolService(s: BitesService | null): void {
  service = s;
}

/** The recognizers in short, for the guide and the authoring persona's instructions (bites/authoring.ts). */
export const BITE_RECOGNIZER_HELP = [
  "Recognizers, best first:",
  `- shape: prefixes (e.g. ["ORD-"], [] for none) then parts, each {chars: ${SHAPE_CHARS.join("|")}, min, max} or {literal: "-"}; optionally check: luhn|mod97 and ignoreCase. A shape too generic to be an identifier (a bare short number, letters only) is refused: add a prefix or a check.`,
  "- builtin: type email, uuid, ip, card, iban or phone. An IP bite has no lookups (its card links to an IP lookup site).",
  "- regex: one whole value, JavaScript syntax, only when a shape can't say it.",
].join("\n");

const RECOGNIZER = () =>
  Type.Object(
    {
      kind: Type.Union([Type.Literal("shape"), Type.Literal("builtin"), Type.Literal("regex")]),
      prefixes: Type.Optional(Type.Array(Type.String())),
      parts: Type.Optional(
        Type.Array(
          Type.Object({
            chars: Type.Optional(Type.String({ description: SHAPE_CHARS.join("|") })),
            min: Type.Optional(Type.Number()),
            max: Type.Optional(Type.Number()),
            literal: Type.Optional(Type.String()),
          }),
        ),
      ),
      type: Type.Optional(Type.String({ description: "builtin: email|uuid|ip|card|iban|phone" })),
      pattern: Type.Optional(Type.String({ description: "regex: one whole value" })),
      check: Type.Optional(Type.String({ description: "luhn|mod97" })),
      ignoreCase: Type.Optional(Type.Boolean()),
    },
    { description: "How a value is recognised." },
  );

export const biteTools: Tool[] = [
  {
    name: "list_bites_tool",
    description: "List the bites (identifiers Rye underlines in chats, with a lookup card): a line each with id, shape, columns, lookups.",
    parameters: Type.Object({}),
  },
  {
    name: "read_bite_tool",
    description: "Read a bite's whole definition (recognizer, columns, lookup SQL and fields) by id or name.",
    parameters: Type.Object({
      bite: Type.Optional(Type.Union([Type.String(), Type.Number()], { description: "Its id or name." })),
    }),
  },
  {
    name: "save_bite_tool",
    description:
      'Create a bite, or with `id` change only the fields given. Only when the user asked for it in this chat. Read guide_tool("bites") first. Never runs a query.',
    parameters: Type.Object({
      id: Type.Optional(Type.Number({ description: "The bite to change. Omit to create one." })),
      name: Type.Optional(Type.String({ description: "Needed to create." })),
      description: Type.Optional(Type.String()),
      recognizer: Type.Optional(RECOGNIZER()),
      columns: Type.Optional(
        Type.Array(Type.Object({ connection: Type.String(), database: Type.Optional(Type.String()), table: Type.String(), column: Type.String() }), {
          description: "Where its values live. Replaces the list.",
        }),
      ),
      lookups: Type.Optional(
        Type.Array(
          Type.Object({
            connection: Type.String(),
            database: Type.Optional(Type.String()),
            sql: Type.String({ description: "One SELECT with :value where the value goes." }),
            fields: Type.Optional(Type.Array(Type.Object({ column: Type.String(), label: Type.String() }))),
          }),
          { description: "Read-only queries for its card, tried in order. Replaces the list." },
        ),
      ),
      enabled: Type.Optional(Type.Boolean({ description: "false: stop underlining it." })),
      samples: Type.Optional(Type.Array(Type.String(), { description: "Example values to check the recognizer against (not stored)." })),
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

const columnText = (c: Bite["columns"][number]) => `${c.connection} / ${c.database ? `${c.database}.` : ""}${c.table}.${c.column}`;

/** "Order number (id 3): ORD- + 2 capital letters + 6 digits · 1 column · 2 lookups" (the save result's second line). */
function biteLine(b: Bite): string {
  const parts = [`${b.name} (id ${b.id}): ${shapeLabel(b.recognizer)}`];
  if (b.columns.length > 0) parts.push(`${b.columns.length} ${b.columns.length === 1 ? "column" : "columns"}`);
  parts.push(b.lookups.length === 0 ? "no lookup" : `${b.lookups.length} ${b.lookups.length === 1 ? "lookup" : "lookups"}`);
  if (!b.enabled) parts.push("off");
  return parts.join(" · ");
}

/** list_bites_tool's line: as `biteLine`, with the columns named. */
function listLine(b: Bite): string {
  const parts = [`${b.name} (id ${b.id}): ${shapeLabel(b.recognizer)}`];
  if (b.columns.length > 0) parts.push(`in ${b.columns.slice(0, 3).map(columnText).join(", ")}${b.columns.length > 3 ? ` +${b.columns.length - 3}` : ""}`);
  parts.push(b.lookups.length === 0 ? "no lookup" : `${b.lookups.length} ${b.lookups.length === 1 ? "lookup" : "lookups"}`);
  if (!b.enabled) parts.push("off");
  return parts.join(" · ");
}

function describeBite(b: Bite): string {
  const lines = [biteLine(b)];
  if (b.description) lines.push(`Description: ${b.description}`);
  lines.push(`Recognizer: ${JSON.stringify(b.recognizer)}`);
  for (const c of b.columns) lines.push(`Column: ${columnText(c)}`);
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

const SAVE_FIELDS = ["name", "description", "recognizer", "columns", "lookups", "enabled"] as const;

/** Who made a bite, for its `sourceRef`: the chat's session, which Settings → Bites resolves to the chat. */
export const sessionRef = (sessionId: string | undefined): string | null => (sessionId ? `session:${sessionId}` : null);

function saveBite(s: BitesService, args: Record<string, unknown>, ctx: BiteToolContext): string {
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
    const bite = s.create({ enabled: true, ...body }, "agent", sessionRef(ctx.sessionId));
    return [`Bite created: ${bite.id}`, biteLine(bite), ...checkLines(bite, samples)].join("\n");
  } catch (err) {
    if (err instanceof BiteError) return `Error: ${err.message} Nothing was saved.`;
    throw err;
  }
}

function listBites(s: BitesService): string {
  const all = s.all();
  return all.length === 0 ? "No bites yet." : all.map(listLine).join("\n");
}

function readBite(s: BitesService, args: Record<string, unknown>): string {
  const ref = args.bite;
  // Without one, the list (what the tool did before list_bites_tool, kept for the authoring chat's habits).
  if (ref === undefined || ref === null || ref === "") return listBites(s);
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

export interface BiteToolContext {
  /** The run's agent: the authoring persona (`BITE_AUTHOR_ID`), a custom agent's id, or none for Rye. */
  agentId?: string;
  /** The chat's session, recorded on a bite the agent creates. */
  sessionId?: string;
  /** A low-context agent's fixed groups (ToolExecutionContext.exactGroups); undefined for every other run. */
  exactGroups?: readonly string[];
}

/** Runs one of the bite tools; the result is text for the model. */
export function runBiteTool(name: string, args: Record<string, unknown>, ctx: BiteToolContext = {}): string {
  if ((BITE_AUTHORING_TOOLS as readonly string[]).includes(name)) {
    if (ctx.agentId !== BITE_AUTHOR_ID) return "Error: bite_catalog_tool is only for the bite authoring chat. Use find_tables_tool to find columns.";
  } else if (ctx.exactGroups && !ctx.exactGroups.includes(BITES_GROUP)) {
    return "Error: this agent doesn't have the bites tools.";
  }
  const s = service;
  if (!s) return "Error: bites aren't available here.";
  if (name === "save_bite_tool") return saveBite(s, args, ctx);
  if (name === "list_bites_tool") return listBites(s);
  if (name === "read_bite_tool") return readBite(s, args);
  if (name === "bite_catalog_tool") return catalog(s, args);
  return `Error: unknown bite tool ${name}.`;
}
