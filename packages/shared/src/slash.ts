/**
 * The "/" commands a message can start with: one table, so the web composer's "/" menu and the CLI's `/help`
 * describe the same commands (docs/design/cli.md §4). Each client offers the ones it can do and keeps its own
 * actions: the web app's in `apps/web/src/utils/slashCommands.ts` (`slashCommandsFor`, `typedSlash`), the CLI's in
 * `apps/cli/src/slash.ts`.
 *
 * Three kinds of command:
 *  - **sent**: the command is the message ("/goal <condition>"); the server answers it (`agent/goal.ts`).
 *  - **lists**: "/sop", "/tool", "/task", "/chat", "/note", "/agent" name something to bring into the message.
 *  - **actions**: "/file", "/voice", "/new", "/quick" do something at once. (There is no "/search": ⌘K opens
 *    search, and "/chat" and "/note" are how a chat or note is brought into the message.)
 */

export type SlashList = "sop" | "tool" | "task" | "chat" | "note" | "agent";
export type SlashAction = "file" | "voice" | "new" | "quick";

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

/** Every command there is, in the menu's order. */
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
  {
    name: "chat",
    aliases: ["conversation", "thread", "context"],
    title: "Bring in a chat",
    description: "Give Rye another chat's gist for context",
    lists: "chat",
    key: "[[",
  },
  { name: "note", aliases: ["notes", "doc"], title: "Bring in a note", description: "Give Rye one of your notes to read", lists: "note", key: "[[" },
  { name: "tool", aliases: ["use"], title: "Use a tool", description: "Ask Rye to use a specific tool", lists: "tool" },
  { name: "agent", aliases: ["ask", "mention"], title: "Ask an agent", description: "Hand this message to one of your agents", lists: "agent", key: "@" },
  { name: "file", aliases: ["attach", "upload", "image"], title: "Attach files", description: "Add files or images to this message", action: "file" },
  { name: "voice", aliases: ["talk", "speak"], title: "Voice mode", description: "Talk with Rye; replies are read aloud", action: "voice" },
  { name: "quick", aliases: ["aside"], title: "Quick chat", description: "Ask on the side without leaving this chat", action: "quick" },
  { name: "new", aliases: ["clear", "reset"], title: "New chat", description: "Start a fresh conversation", action: "new" },
];

/**
 * The commands matching what follows the "/": all of them for nothing; else names starting with it first, then
 * aliases starting with it, then a word of the title starting with it. Nothing else (a "/" that matches nothing
 * is just text, so the menu closes).
 */
export function matchSlashCommands<C extends SlashCommand>(commands: C[], query: string): C[] {
  const q = query.trim().toLowerCase();
  if (!q) return commands;
  const byName = commands.filter((c) => c.name.startsWith(q));
  const byAlias = commands.filter((c) => !byName.includes(c) && (c.aliases ?? []).some((a) => a.startsWith(q)));
  const seen = new Set<C>([...byName, ...byAlias]);
  const byTitle = commands.filter((c) => !seen.has(c) && c.title.toLowerCase().split(/[^a-z]+/).some((w) => w.startsWith(q)));
  return [...byName, ...byAlias, ...byTitle];
}

/** The command a name or alias means exactly ("runbook" → /sop), or undefined. */
export function slashCommandNamed<C extends SlashCommand>(commands: C[], name: string): C | undefined {
  const n = name.toLowerCase();
  return commands.find((c) => c.name === n) ?? commands.find((c) => (c.aliases ?? []).includes(n));
}
