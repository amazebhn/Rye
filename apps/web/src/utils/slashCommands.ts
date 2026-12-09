/**
 * The chat composer's "/" menu: what can be typed after a "/" at the start of a message, and how what is typed
 * is read. Plain functions (no React, no DOM), shared by MentionComposer and the tests.
 *
 * Three kinds of command:
 *  - **sent**: the command is the message ("/goal <condition>"): choosing it writes "/goal " and the menu closes
 *    (the user found a card describing it while they typed too much); Enter sends it as typed, and the server
 *    answers it (`agent/goal.ts`).
 *  - **lists**: "/sop", "/tool", "/task", "/agent" list things to pick after a space ("/sop deploy"); picking one
 *    removes what was typed and adds it to the message (a chip, or an agent's pill).
 *  - **actions**: "/file", "/voice", "/new", "/search", "/quick" do something at once; what was typed is removed.
 */

export type SlashList = "sop" | "tool" | "task" | "agent";
export type SlashAction = "file" | "voice" | "new" | "search" | "quick";

export interface SlashCommand {
  /** What is typed after "/". */
  name: string;
  /** Other names it is found by ("runbook" for /sop). Never shown. */
  aliases?: string[];
  title: string;
  description: string;
  /** A sent command: what goes after its name, shown in the menu's row ("what done looks like"). */
  args?: string;
  /** A list command: what is picked after a space. */
  lists?: SlashList;
  /** An action command. */
  action?: SlashAction;
  /** Another way in, shown as a key cap: "#", "@", "⌘K". */
  key?: string;
}

/** Every command there is, in the menu's order; each composer offers those it can do (`slashCommandsFor`). */
export const SLASH_COMMANDS: SlashCommand[] = [
  {
    name: "goal",
    aliases: ["until", "loop", "autopilot"],
    title: "Set a goal",
    description: "Keep working until a condition is met",
    args: "what done looks like",
  },
  { name: "sop", aliases: ["runbook", "procedure", "playbook"], title: "Follow an SOP", description: "Have Rye follow one of your runbooks", lists: "sop" },
  { name: "task", aliases: ["ticket", "todo"], title: "Point at a task", description: "Give Rye one of your tasks to read", lists: "task", key: "#" },
  { name: "tool", aliases: ["use"], title: "Use a tool", description: "Ask Rye to use a specific tool", lists: "tool" },
  { name: "agent", aliases: ["ask", "mention"], title: "Ask an agent", description: "Hand this message to one of your agents", lists: "agent", key: "@" },
  { name: "file", aliases: ["attach", "upload", "image"], title: "Attach files", description: "Add files or images to this message", action: "file" },
  { name: "voice", aliases: ["talk", "speak"], title: "Voice mode", description: "Talk with Rye; replies are read aloud", action: "voice" },
  { name: "quick", aliases: ["aside"], title: "Quick chat", description: "Ask on the side without leaving this chat", action: "quick" },
  { name: "new", aliases: ["clear", "reset"], title: "New chat", description: "Start a fresh conversation", action: "new" },
  { name: "search", aliases: ["find"], title: "Search", description: "Chats, notes, tasks and more", action: "search" },
];

/** What a composer can do, which decides the commands it offers. */
export interface SlashAbilities {
  /** The server answers "/goal" (Rye's own chats; not a code session). */
  goal?: boolean;
  /** SOPs, tools and tasks can be added to the message. */
  references?: boolean;
  /** There are agents to hand a message to. */
  agents?: boolean;
  actions?: Partial<Record<SlashAction, boolean>>;
}

export function slashCommandsFor(can: SlashAbilities, all: SlashCommand[] = SLASH_COMMANDS): SlashCommand[] {
  return all.filter((c) => {
    if (c.name === "goal") return Boolean(can.goal);
    if (c.lists === "agent") return Boolean(can.agents);
    if (c.lists) return Boolean(can.references);
    if (c.action) return Boolean(can.actions?.[c.action]);
    return false;
  });
}

/** What is being typed at the caret, read from the message so far. */
export type TypedSlash =
  /** "/", "/go": choosing a command. `length` is what choosing replaces (from the "/" to the caret). */
  | { stage: "command"; query: string; length: number }
  /** "/sop dep": choosing from a list command's list. */
  | { stage: "list"; command: SlashCommand; query: string; length: number }
  /** "/goal …": typing a sent command's arguments (nothing is shown; Enter sends). */
  | { stage: "args"; command: SlashCommand; query: string; length: number };

/**
 * The command being typed, given the message's text from its start to the caret. Only at the very start of the
 * message and on its first line, as in Slack and Claude Code: a "/" anywhere else ("and/or", a path) is text.
 */
export function typedSlash(beforeCaret: string, commands: SlashCommand[]): TypedSlash | null {
  if (!beforeCaret.startsWith("/") || beforeCaret.includes("\n")) return null;
  const word = /^\/([a-z]*)$/i.exec(beforeCaret);
  if (word) return { stage: "command", query: word[1].toLowerCase(), length: beforeCaret.length };
  const withArgs = /^\/([a-z]+) (.*)$/i.exec(beforeCaret);
  if (!withArgs) return null;
  const command = commands.find((c) => c.name === withArgs[1].toLowerCase());
  if (!command) return null;
  if (command.lists) return { stage: "list", command, query: withArgs[2], length: beforeCaret.length };
  if (command.args) return { stage: "args", command, query: withArgs[2], length: beforeCaret.length };
  return null;
}

/**
 * The commands matching what follows the "/": all of them for nothing; else names starting with it first, then
 * aliases starting with it, then a word of the title starting with it. Nothing else (a "/" that matches nothing
 * is just text, so the menu closes).
 */
export function matchSlashCommands(commands: SlashCommand[], query: string): SlashCommand[] {
  const q = query.trim().toLowerCase();
  if (!q) return commands;
  const byName = commands.filter((c) => c.name.startsWith(q));
  const byAlias = commands.filter((c) => !byName.includes(c) && (c.aliases ?? []).some((a) => a.startsWith(q)));
  const seen = new Set([...byName, ...byAlias]);
  const byTitle = commands.filter((c) => !seen.has(c) && c.title.toLowerCase().split(/[^a-z]+/).some((w) => w.startsWith(q)));
  return [...byName, ...byAlias, ...byTitle];
}

/**
 * A sent command ("/goal …") at the start of a message the user sent, read as the server reads it (`agent/goal.ts`:
 * leading spaces allowed, any case, then a space or the end): where its "/name" starts and ends, so the sent message
 * shows it coloured as the composer did. Null for any other message, a list or action command included (those never
 * stay in a sent message's text).
 */
export function sentCommandSpan(text: string, commands: SlashCommand[] = SLASH_COMMANDS): { start: number; end: number } | null {
  const m = /^(\s*)\/([a-z]+)(?=\s|$)/i.exec(text);
  if (!m) return null;
  const name = m[2].toLowerCase();
  if (!commands.some((c) => c.args && c.name === name)) return null;
  return { start: m[1].length, end: m[0].length };
}
