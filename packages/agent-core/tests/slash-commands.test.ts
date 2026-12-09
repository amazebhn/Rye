import { describe, expect, test } from "bun:test";
import {
  matchSlashCommands,
  sentCommandSpan,
  SLASH_COMMANDS,
  slashCommandsFor,
  typedSlash,
} from "../../../apps/web/src/utils/slashCommands";
import { parseGoalCommand } from "../src/agent/goal.js";

const all = slashCommandsFor({ goal: true, references: true, agents: true, actions: { file: true, voice: true, new: true, search: true, quick: true } });

describe("the composer's / menu", () => {
  test("a composer offers only what it can do", () => {
    expect(all.map((c) => c.name)).toEqual(SLASH_COMMANDS.map((c) => c.name));
    const quick = slashCommandsFor({ references: true, agents: false, actions: { file: true, search: true } });
    expect(quick.map((c) => c.name)).toEqual(["sop", "task", "tool", "file", "search"]);
    expect(slashCommandsFor({})).toEqual([]);
  });

  test("only a / at the very start of the message, on its first line", () => {
    expect(typedSlash("/", all)).toEqual({ stage: "command", query: "", length: 1 });
    expect(typedSlash("/Go", all)).toEqual({ stage: "command", query: "go", length: 3 });
    for (const text of ["and/or", " /goal", "hello /sop", "/usr/bin", "/goal\nmore", "/2024", "/a-b"]) {
      expect(typedSlash(text, all)?.stage === "command" ? text : null).toBeNull();
    }
  });

  test("a list command lists after a space; a sent command shows what goes after it", () => {
    const sop = typedSlash("/sop deploy pro", all);
    expect(sop).toMatchObject({ stage: "list", query: "deploy pro", length: 15 });
    expect(sop?.command.lists).toBe("sop");
    expect(typedSlash("/task ", all)).toMatchObject({ stage: "list", query: "" });
    expect(typedSlash("/goal revenue matches", all)).toMatchObject({ stage: "args", query: "revenue matches" });
    // An action takes nothing after it, an unknown word is just text, and the list stays on the first line.
    expect(typedSlash("/file x", all)).toBeNull();
    expect(typedSlash("/nope x", all)).toBeNull();
    expect(typedSlash("/sop a\nb", all)).toBeNull();
    // Not offered here: then it is just text.
    expect(typedSlash("/goal x", slashCommandsFor({ references: true }))).toBeNull();
  });

  test("names first, then aliases, then a word of the title; nothing else", () => {
    expect(matchSlashCommands(all, "").length).toBe(all.length);
    expect(matchSlashCommands(all, "s").slice(0, 2).map((c) => c.name)).toEqual(["sop", "search"]);
    expect(matchSlashCommands(all, "runbook").map((c) => c.name)).toEqual(["sop"]);
    expect(matchSlashCommands(all, "attach")[0].name).toBe("file");
    expect(matchSlashCommands(all, "ticket")[0].name).toBe("task");
    expect(matchSlashCommands(all, "clear")[0].name).toBe("new");
    expect(matchSlashCommands(all, "usr")).toEqual([]);
  });

  test("what /goal writes is what the server reads", () => {
    expect(parseGoalCommand("/goal ")).toEqual({ kind: "show" });
    expect(parseGoalCommand("/goal revenue matches the ledger")).toEqual({ kind: "set", condition: "revenue matches the ledger" });
    expect(parseGoalCommand("/goal clear")).toEqual({ kind: "clear" });
  });

  test("a sent message colours exactly the commands the server reads as one", () => {
    expect(sentCommandSpan("/goal revenue matches the ledger")).toEqual({ start: 0, end: 5 });
    expect(sentCommandSpan("/goal")).toEqual({ start: 0, end: 5 });
    expect(sentCommandSpan("  /GOAL\nship it")).toEqual({ start: 2, end: 7 });
    for (const text of ["/goals are nice", "the /goal is", "/sop deploy", "/new", "and/or", "/goal/"]) {
      expect(sentCommandSpan(text)).toBeNull();
    }
    // Whatever is coloured is what the server takes as /goal, and nothing else is.
    for (const text of ["/goal x", "  /GOAL\nship it", "/goals are nice", "the /goal is", "/goal/"]) {
      expect(sentCommandSpan(text) !== null).toBe(parseGoalCommand(text) !== null);
    }
  });
});
