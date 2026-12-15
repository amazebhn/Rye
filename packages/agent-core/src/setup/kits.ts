/**
 * Starter kits (docs/design/onboarding.md §5.13): a few example tasks, a notes folder, and one agent, offered by
 * role in setup's About you step and never preselected. **Never twice and never over anything:** each applied kit is
 * remembered in the setup state, and before writing anything a kit checks that it isn't there already (a task with
 * the same title and `#starter`, an agent with the tag, a note at the path). Notes go into a `Rye starter/` folder
 * when the vault already has notes, so nothing of the user's is touched. Tasks are made by the actor `setup`, so a
 * task given to Rye starts no run (only the user's own assignment does).
 */

import type { SetupState } from "@rye/shared";

export type KitRole = "analyst" | "engineer" | "support" | "product" | "general";

/** "Data analyst" → analyst; anything not recognised → general. */
export function kitRole(role: string): KitRole {
  const r = role.toLowerCase();
  if (/analy|data|bi\b|report/.test(r)) return "analyst";
  if (/engineer|develop|program|software|devops|sre/.test(r)) return "engineer";
  if (/support|success|service|help ?desk/.test(r)) return "support";
  if (/product|pm\b|research/.test(r)) return "product";
  return "general";
}

interface StarterTask {
  title: string;
  forRye?: boolean;
  notes?: string;
}

const TASKS: Record<KitRole, StarterTask[]> = {
  analyst: [
    { title: "Revenue by region, last week", forRye: true },
    { title: "Write down what 'active customer' means", notes: "So every report counts it the same way." },
    { title: "Check the refunds dashboard" },
  ],
  engineer: [
    { title: "Find where order totals are computed", forRye: true },
    { title: "List the services that write to the orders table" },
    { title: "Review the slowest queries from last week" },
  ],
  support: [
    { title: "Summarise this week's top ticket reasons", forRye: true },
    { title: "Write a reply template for refund requests" },
    { title: "Check which customers wrote in more than twice" },
  ],
  product: [
    { title: "How many people used the newest feature last week?", forRye: true },
    { title: "Write down what counts as an active user" },
    { title: "List the questions for the next customer call" },
  ],
  general: [
    { title: "Ask Rye what it can look into", forRye: true },
    { title: "Write down the reports you check every week" },
    { title: "Try Tasks: add one with a due date" },
  ],
};

interface StarterAgent {
  slug: string;
  name: string;
  description: string;
  instructions: string;
}

const AGENTS: Record<Exclude<KitRole, "general">, StarterAgent> = {
  analyst: {
    slug: "checker",
    name: "Checker",
    description: "Double-checks a query's joins and filters before you trust its number.",
    instructions:
      "You check other people's numbers. Given a question and the query or answer that came back, look at the tables it used, how it joined them and what it filtered on. Look for rows counted twice, filters that drop too much, the wrong date column, and columns that look right but hold something else. Say plainly whether you'd trust the number, what you checked, and what you'd change.",
  },
  engineer: {
    slug: "reviewer",
    name: "Reviewer",
    description: "Reads a diff or a function and says what could break.",
    instructions:
      "You review code. Read the change or function you're given and the code around it. Say what could break, for whom, and how likely it is, most serious first; point at the line. Skip style unless it hides a bug. If nothing looks wrong, say so in one line.",
  },
  support: {
    slug: "triage",
    name: "Triage",
    description: "Reads a ticket, finds the customer and recent errors, drafts a reply.",
    instructions:
      "You triage support tickets. Read the ticket, find the customer and anything recent about them (orders, errors, earlier tickets) with the tools you have, then say what is going on in two or three lines and draft a short, friendly reply. Say what you couldn't check.",
  },
  product: {
    slug: "researcher",
    name: "Researcher",
    description: "Pulls usage numbers for a feature.",
    instructions:
      "You answer product questions with numbers. Find how many people used a feature, how often, and how that changed over time, from the data you can reach. Say where each number came from and what it leaves out.",
  },
};

export const NOTES_KIT_FILES: { path: string; content: string }[] = [
  {
    path: "Welcome to notes.md",
    content:
      "# Welcome to notes\n\nNotes are Markdown files in a folder on this computer. Edit them here or in any editor.\n\n- Link a note with [[double brackets]].\n- Tick a step: - [ ] like this\n- Tag a line with #tags.\n\nRye reads a note only when you attach it to a message or ask it to search your notes.\n",
  },
  {
    path: "Meetings/Meeting template.md",
    content: "# Meeting: \n\n**When:** \n**Who:** \n\n## Notes\n\n## Decisions\n\n## Next steps\n\n- [ ] \n",
  },
];

/** Empty folders the notes kit makes (Meetings gets its template). */
export const NOTES_KIT_FOLDERS = ["Inbox", "Projects"];

export interface KitOffer {
  /** "tasks:analyst", "agent:checker", "notes" */
  id: string;
  kind: "tasks" | "agent" | "notes";
  title: string;
  /** Exactly what it adds. */
  adds: string;
  /** Already applied (never offered again). */
  applied: boolean;
}

/** The kits for a role, each marked applied when the setup state says so. */
export function kitsFor(role: string, state: Pick<SetupState, "kits">): KitOffer[] {
  const r = kitRole(role);
  const applied = new Set(state.kits);
  const tasks = TASKS[r];
  const offers: KitOffer[] = [
    {
      id: `tasks:${r}`,
      kind: "tasks",
      title: "Example tasks",
      adds: `3 tasks labelled #starter: "${tasks[0].title}" for Rye, and ${tasks.length - 1} todos for you. Nothing starts until you say so.`,
      // One set of example tasks per install, whichever role's: a role changed later doesn't offer another.
      applied: state.kits.some((k) => k.startsWith("tasks:")),
    },
    {
      id: "notes",
      kind: "notes",
      title: "A notes folder",
      adds: "Inbox, Projects and Meetings folders, a meeting template, and a note on how notes work.",
      applied: applied.has("notes"),
    },
  ];
  if (r !== "general") {
    const a = AGENTS[r];
    offers.push({ id: `agent:${a.slug}`, kind: "agent", title: `An agent: @${a.slug}`, adds: a.description, applied: applied.has(`agent:${a.slug}`) });
  }
  return offers;
}

export interface KitDeps {
  tasks: {
    list: (filter: { label?: string; status?: "all" }) => { tasks: Array<{ title: string; number?: number | null }> };
    create: (input: unknown, actor: string) => { title: string; number?: number | null };
  };
  agents: {
    getBySlug: (slug: string) => unknown | null;
    create: (input: { name: string; slug: string; description: string; instructions: string }) => { slug: string; name: string };
  };
  notes: {
    tree: () => { notes: Array<{ path: string }>; folders: string[] };
    create: (path: string, content: string) => unknown;
    createFolder: (path: string) => unknown;
  };
}

export interface KitResult {
  id: string;
  /** What was made ("T-1 Revenue by region, last week", "@checker", "Inbox/"). */
  added: string[];
  /** What was already there and kept. */
  kept: string[];
}

/** Applies one kit. Throws on an unknown id. The caller records `id` in the setup state. */
export function applyKit(id: string, deps: KitDeps): KitResult {
  const result: KitResult = { id, added: [], kept: [] };
  if (id.startsWith("tasks:")) {
    const role = id.slice(6) as KitRole;
    const list = TASKS[role];
    if (!list) throw new Error(`Unknown kit: ${id}`);
    const existing = new Set(deps.tasks.list({ label: "starter", status: "all" }).tasks.map((t) => t.title));
    for (const t of list) {
      if (existing.has(t.title)) {
        result.kept.push(t.title);
        continue;
      }
      const made = deps.tasks.create({ title: t.title, notes: t.notes ?? "", labels: ["starter"], assignee: t.forRye ? "rye" : "me" }, "setup");
      result.added.push(made.number ? `T-${made.number} ${made.title}` : made.title);
    }
    return result;
  }
  if (id.startsWith("agent:")) {
    const slug = id.slice(6);
    const agent = Object.values(AGENTS).find((a) => a.slug === slug);
    if (!agent) throw new Error(`Unknown kit: ${id}`);
    if (deps.agents.getBySlug(slug)) {
      result.kept.push(`@${slug}`);
      return result;
    }
    const made = deps.agents.create({ name: agent.name, slug: agent.slug, description: agent.description, instructions: agent.instructions });
    result.added.push(`@${made.slug}`);
    return result;
  }
  if (id === "notes") {
    const tree = deps.notes.tree();
    // A vault with notes in it (an Obsidian vault, say) gets the kit in a folder of its own.
    const prefix = tree.notes.length > 0 ? "Rye starter/" : "";
    const have = new Set(tree.notes.map((n) => n.path.toLowerCase()));
    const folders = new Set(tree.folders.map((f) => f.toLowerCase()));
    for (const folder of NOTES_KIT_FOLDERS) {
      const path = prefix + folder;
      if (folders.has(path.toLowerCase())) {
        result.kept.push(`${path}/`);
        continue;
      }
      try {
        deps.notes.createFolder(path);
        result.added.push(`${path}/`);
      } catch {
        result.kept.push(`${path}/`);
      }
    }
    for (const file of NOTES_KIT_FILES) {
      const path = prefix + file.path;
      if (have.has(path.toLowerCase())) {
        result.kept.push(path);
        continue;
      }
      try {
        deps.notes.create(path, file.content);
        result.added.push(path);
      } catch {
        // Already on disk (made since the tree was read): kept.
        result.kept.push(path);
      }
    }
    return result;
  }
  throw new Error(`Unknown kit: ${id}`);
}

/** Every kit id that exists (the route refuses others). */
export const KIT_IDS = [...Object.keys(TASKS).map((r) => `tasks:${r}`), ...Object.values(AGENTS).map((a) => `agent:${a.slug}`), "notes"];
