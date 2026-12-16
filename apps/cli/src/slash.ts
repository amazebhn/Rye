import { SLASH_COMMANDS, matchSlashCommands, slashCommandNamed, type SlashCommand } from "@rye/shared";

/**
 * The chat's "/" commands in the terminal (docs/design/cli.md §4). The shared table (`SLASH_COMMANDS`, the web
 * composer's menu) gives the ones a terminal can do; the CLI adds its own, answered here without the server.
 */

export type CliSlash = "help" | "continue" | "session" | "new" | "model" | "env" | "pii" | "sop" | "task" | "chat" | "note" | "open" | "exit";

export interface CliSlashCommand extends SlashCommand {
  /** What the CLI does with it; absent: the message is sent as typed and the server answers it (/goal). */
  cli?: CliSlash;
}

/** The shared commands a terminal can do, in the shared table's order. */
const FROM_SHARED: Partial<Record<string, CliSlash | "send">> = {
  goal: "send",
  sop: "sop",
  task: "task",
  chat: "chat",
  note: "note",
  new: "new",
};

const ARGS: Partial<Record<CliSlash, string>> = {
  sop: "id or title words",
  task: "T-12",
  chat: "id or title words",
  note: "name or path",
};

/** The CLI's own commands (not in the web menu). */
const CLI_ONLY: CliSlashCommand[] = [
  { name: "help", aliases: ["?", "commands"], title: "Help", description: "List these commands", cli: "help" },
  { name: "continue", aliases: ["go", "resume"], title: "Continue", description: "Carry on after the tool-round pause", cli: "continue" },
  { name: "session", aliases: ["id"], title: "Session", description: "Print this chat's id, session and web address", cli: "session" },
  {
    name: "open",
    aliases: ["web", "browser"],
    title: "Open in the browser",
    description: "Open this chat in the web app, at the last thing linked (a message number: that message)",
    args: "message",
    cli: "open",
  },
  { name: "model", title: "Model", description: "Use another model for the next messages (no id: show it)", args: "id", cli: "model" },
  { name: "env", aliases: ["environment"], title: "Environment", description: "Run the next messages in another environment", args: "key", cli: "env" },
  { name: "pii", aliases: ["privacy"], title: "PII mode", description: "Turn PII mode on or off for this chat (nothing: show it)", args: "on | off", cli: "pii" },
  { name: "exit", aliases: ["quit", "bye"], title: "Exit", description: "Leave the chat", cli: "exit" },
];

export const CLI_SLASH_COMMANDS: CliSlashCommand[] = [
  ...SLASH_COMMANDS.flatMap((c): CliSlashCommand[] => {
    const does = FROM_SHARED[c.name];
    if (!does) return [];
    if (does === "send") return [{ ...c }];
    return [{ ...c, cli: does, ...(ARGS[does] ? { args: ARGS[does] } : {}) }];
  }),
  ...CLI_ONLY,
];

export type ReadSlash =
  /** Not a command: send it as written. */
  | { kind: "text" }
  /** A command the server answers (/goal): send it as written. */
  | { kind: "send"; command: CliSlashCommand }
  | { kind: "cli"; command: CliSlashCommand; does: CliSlash; arg: string }
  /** "/something" that is no command. */
  | { kind: "unknown"; name: string; suggestions: CliSlashCommand[] };

/**
 * How a typed line is read. A command is "/" and a word at the very start ("/goal …", "/sop deploy"); a "/" that
 * isn't followed by a word ("/usr/bin is…", "/ 2") is text, as is a line starting with a space.
 */
export function readSlash(line: string, commands: CliSlashCommand[] = CLI_SLASH_COMMANDS): ReadSlash {
  const m = /^\/([a-z?]+)(?:\s+([\s\S]*))?$/i.exec(line);
  if (!m) return { kind: "text" };
  const command = slashCommandNamed(commands, m[1]);
  if (!command) return { kind: "unknown", name: m[1], suggestions: matchSlashCommands(commands, m[1]).slice(0, 3) };
  if (!command.cli) return { kind: "send", command };
  return { kind: "cli", command, does: command.cli, arg: (m[2] ?? "").trim() };
}

/** The `/help` table: "/name args", padded, then what it does. */
export function slashHelp(commands: CliSlashCommand[] = CLI_SLASH_COMMANDS): string[] {
  const left = commands.map((c) => `/${c.name}${c.args ? ` <${c.args}>` : ""}`);
  const width = Math.max(...left.map((l) => l.length)) + 2;
  return commands.map((c, i) => `${left[i].padEnd(width)}${c.description}`);
}

/** `/pii on|off`: true, false, or null when the word isn't one of those. */
export function onOff(word: string): boolean | null {
  const w = word.trim().toLowerCase();
  if (["on", "yes", "true", "1", "enable"].includes(w)) return true;
  if (["off", "no", "false", "0", "disable"].includes(w)) return false;
  return null;
}
