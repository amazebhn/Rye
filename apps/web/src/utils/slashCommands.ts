/**
 * The chat composer's "/" menu: what can be typed after a "/" at the start of a message, and how what is typed
 * is read. Plain functions (no React, no DOM), shared by MentionComposer and the tests.
 *
 * Three kinds of command:
 *  - **sent**: the command is the message ("/goal <condition>"): choosing it writes "/goal " and the menu closes
 *    (the user found a card describing it while they typed too much); Enter sends it as typed, and the server
 *    answers it (`agent/goal.ts`).
 *  - **lists**: "/sop", "/tool", "/task", "/chat", "/note", "/agent" list things to pick after a space ("/sop deploy");
 *    picking one removes what was typed and adds it to the message (a chip for an SOP or tool; an inline pill for a
 *    task, chat, note or agent, the same pill "#", "[[" and "@" make).
 *  - **actions**: "/file", "/voice", "/new", "/quick" do something at once; what was typed is removed. (There is no
 *    "/search": ⌘K opens search, and "/chat" and "/note" are how a chat or note is brought into the message.)
 */

import { SLASH_COMMANDS, matchSlashCommands, type SlashAction, type SlashCommand, type SlashList } from "@rye/shared";

// The table itself (every command, in the menu's order) and its matching are shared with the CLI's /help
// (`packages/shared/src/slash.ts`); what a composer can do and how its text is read stay here.
export { SLASH_COMMANDS, matchSlashCommands };
export type { SlashAction, SlashCommand, SlashList };

/** What a composer can do, which decides the commands it offers. */
export interface SlashAbilities {
  /** The server answers "/goal" (Rye's own chats; not a code session). */
  goal?: boolean;
  /** SOPs, tools, tasks, chats and notes can be added to the message. */
  references?: boolean;
  /** There are notes to point at (a vault exists, or the notes tree loaded with notes in it): "/note". */
  notes?: boolean;
  /** There are agents to hand a message to. */
  agents?: boolean;
  actions?: Partial<Record<SlashAction, boolean>>;
}

export function slashCommandsFor(can: SlashAbilities, all: SlashCommand[] = SLASH_COMMANDS): SlashCommand[] {
  return all.filter((c) => {
    if (c.name === "goal") return Boolean(can.goal);
    if (c.lists === "agent") return Boolean(can.agents);
    if (c.lists === "note") return Boolean(can.references && can.notes);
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
