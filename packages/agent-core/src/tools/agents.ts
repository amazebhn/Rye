/**
 * Agent tools: list the custom agents, read one in full, and create or update one.
 *
 * An agent is named the way a person would name it: by id (agt_…), by @tag or by
 * name. That is what lets an agent find and improve itself or a teammate, since
 * a model rarely knows an id.
 */

import { type Tool } from "@earendil-works/pi-ai";
import { Type } from "typebox";
import type { AgentDefinition, AgentStore } from "../agents/store.js";

const AGENT_REF = "The agent's id (e.g. 'agt_a1b2c3d4'), its @tag (e.g. '@db') or its name.";

export const agentTools: Tool[] = [
  {
    name: "list_agents_tool",
    description:
      "List the custom agents: id, @tag, name, one-line description, model and pre-loaded tool groups. Use it to find an agent's id or tag (your own included) before reading or updating it.",
    parameters: Type.Object({}),
  },
  {
    name: "read_agent_tool",
    description:
      "Read one custom agent in full, including its current instructions. Read an agent before changing its instructions, so the update keeps what should stay.",
    parameters: Type.Object({
      agent: Type.String({ description: AGENT_REF }),
    }),
  },
  {
    name: "save_agent_tool",
    description:
      "Create a new custom agent or update an existing one. Omit `id` to create (then `name` and `instructions` are required). To update, pass `id` (an id, an @tag or a name) and only the fields that change; anything left out is kept. `instructions` replaces the agent's whole instructions, so read the current ones first (read_agent_tool) and send the full new text.",
    parameters: Type.Object({
      id: Type.Optional(Type.String({ description: `The agent to update: ${AGENT_REF} Omit only when creating a new agent.` })),
      name: Type.Optional(Type.String({ description: "Display name (e.g. 'Database Specialist'). Required for a new agent; leave out to keep an existing agent's name." })),
      slug: Type.Optional(Type.String({ description: "Short @handle without '@' (e.g. 'db'). Auto-generated from name if omitted on a new agent; leave out to keep an existing agent's tag." })),
      description: Type.Optional(Type.String({ description: "One-line summary of what this agent specializes in" })),
      instructions: Type.Optional(
        Type.String({
          description:
            "Full Markdown instructions defining the agent's role, workflow, domain rules, and tone. Required for a new agent. On an update they replace the old instructions entirely; leave out to keep them.",
        }),
      ),
      avatar_gradient: Type.Optional(
        Type.Union(
          [
            Type.Literal("sunset"),
            Type.Literal("ocean"),
            Type.Literal("emerald"),
            Type.Literal("violet"),
            Type.Literal("amber"),
            Type.Literal("rose"),
            Type.Literal("cyan"),
            Type.Literal("slate"),
          ],
          {
            description:
              "Preset gradient color for a new agent's avatar. Leave out when updating unless the user asked for a different color; an agent's profile image is never replaced by it.",
          },
        ),
      ),
      tool_groups: Type.Optional(
        Type.Array(Type.String(), {
          description: "Optional list of tool groups to pre-load (e.g. ['sql', 'aws', 'code_search', 'jira', 'git', 'results', 'artifacts']).",
        }),
      ),
    }),
  },
];

const tagLine = (a: AgentDefinition) => `${a.name} (@${a.slug}, id=${a.id})`;

/** The agent a model means by an id, an @tag or a name (case and surrounding spaces ignored); null when none or several match. */
export function findAgent(store: AgentStore, ref: string): AgentDefinition | null {
  const raw = ref.trim();
  if (!raw) return null;
  const byId = store.get(raw);
  if (byId) return byId;
  const bare = raw.replace(/^@/, "");
  // An exact tag first, so a name that happens to slugify to another agent's tag can't shadow it.
  const all = store.list();
  const byTag = all.find((a) => a.slug === bare.toLowerCase());
  if (byTag) return byTag;
  const named = all.filter((a) => a.name.trim().toLowerCase() === bare.toLowerCase());
  if (named.length === 1) return named[0];
  if (named.length > 1) return null;
  return store.getBySlug(bare);
}

function noSuchAgent(store: AgentStore, ref: string): string {
  const all = store.list();
  if (all.length === 0) return `No agent matches "${ref}": there are no custom agents yet.`;
  return `No single agent matches "${ref}". Agents: ${all.map(tagLine).join("; ")}. Pass one of these ids.`;
}

export function listAgentsTool(store: AgentStore): string {
  const all = store.list();
  if (all.length === 0) return "There are no custom agents yet.";
  const lines = all.map((a) => {
    const desc = a.description.trim().replace(/\s+/g, " ");
    const extras = [a.model ? `model ${a.model}` : "", a.tool_groups.length > 0 ? `tools ${a.tool_groups.join(", ")}` : ""].filter(Boolean).join("; ");
    return `- id=${a.id} · @${a.slug} · ${a.name}${desc ? `: ${desc}` : ""}${extras ? ` (${extras})` : ""}`;
  });
  return `${all.length} agent${all.length === 1 ? "" : "s"}:\n${lines.join("\n")}`;
}

export function readAgentTool(store: AgentStore, args: { agent?: string }): string {
  const ref = String(args.agent ?? "").trim();
  if (!ref) return "Say which agent: its id, @tag or name.";
  const a = findAgent(store, ref);
  if (!a) return noSuchAgent(store, ref);
  return [
    `id: ${a.id}`,
    `tag: @${a.slug}`,
    `name: ${a.name}`,
    `description: ${a.description.trim() || "(none)"}`,
    `model: ${a.model ?? "(the chat's default)"}`,
    `environment: ${a.env ?? "(the chat's default)"}`,
    `tool groups: ${a.tool_groups.join(", ") || "(none pre-loaded)"}`,
    `picture: ${a.avatar.kind === "image" ? "a profile image" : `${a.avatar.value} gradient`}`,
    "",
    "Instructions:",
    a.instructions,
  ].join("\n");
}

export function saveAgentTool(
  store: AgentStore,
  args: {
    id?: string;
    name?: string;
    slug?: string;
    description?: string;
    instructions?: string;
    avatar_gradient?: string;
    tool_groups?: string[];
  },
): string {
  const text = (v: unknown) => (typeof v === "string" && v.trim() ? v : undefined);
  const name = text(args.name);
  const instructions = text(args.instructions);
  const gradient = text(args.avatar_gradient);

  const ref = text(args.id);
  if (ref) {
    const existing = findAgent(store, ref);
    if (!existing) return noSuchAgent(store, ref);
    // A picture the user uploaded is theirs: a colour the model filled in must not replace it.
    const keepsImage = existing.avatar.kind === "image";
    const updated = store.update(existing.id, {
      ...(name ? { name } : {}),
      ...(text(args.slug) ? { slug: args.slug } : {}),
      ...(args.description !== undefined ? { description: args.description } : {}),
      ...(instructions ? { instructions } : {}),
      ...(gradient && !keepsImage ? { avatar: { kind: "gradient" as const, value: gradient } } : {}),
      ...(args.tool_groups ? { tool_groups: args.tool_groups } : {}),
    });
    if (!updated) return `Failed to update agent id=${existing.id}`;
    return `Agent saved with id=${updated.id} (@${updated.slug})${gradient && keepsImage ? ". Its profile image was kept." : ""}`;
  }

  if (!name || !instructions) {
    return "A new agent needs both `name` and `instructions`. To update an existing agent instead, pass `id` (its id, @tag or name).";
  }
  // Leaving `id` out on an agent that exists would quietly make a second one with a numbered tag.
  const same = store.list().find((a) => a.name.trim().toLowerCase() === name.trim().toLowerCase());
  if (same) {
    return `An agent named ${tagLine(same)} already exists. To change it, call save_agent_tool again with id="${same.id}"; for a separate agent, choose another name.`;
  }
  const created = store.create({
    name,
    slug: args.slug,
    description: args.description,
    instructions,
    ...(gradient ? { avatar: { kind: "gradient", value: gradient } } : {}),
    tool_groups: args.tool_groups,
  });
  return `Agent saved with id=${created.id} (@${created.slug})`;
}
