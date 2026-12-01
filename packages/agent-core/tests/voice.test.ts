import { describe, expect, test } from "bun:test";
import {
  isContinueReply,
  isLikelyEcho,
  isStopCommand,
  matchApproval,
  matchChoice,
  pauseSpeech,
  promptSpeech,
  speakableText,
  splitSentences,
} from "@rye/shared";
import { attachTurnContext, buildTurnContext, stripTurnContext, VOICE_NOTE } from "../src/agent/turn-context.js";
import { isVoiceRequest } from "../src/agents/turns.js";

const now = new Date("2026-11-23T19:03:00Z");

describe("voice turn context", () => {
  test("a voice turn carries the voice note inside its rye_context block", () => {
    const block = buildTurnContext({ now, timeZone: "UTC", notes: ["note"], voice: true });
    expect(block).toContain(VOICE_NOTE);
    expect(block.indexOf(VOICE_NOTE)).toBeGreaterThan(block.indexOf("<rye_context>"));
    expect(block.indexOf(VOICE_NOTE)).toBeLessThan(block.indexOf("</rye_context>"));
    expect(VOICE_NOTE).toContain("read aloud");
    expect(VOICE_NOTE).toContain("Use tools exactly as you normally would");
    // Replies are spoken as they stream, so tools come first and nothing narrates them.
    expect(VOICE_NOTE).toContain("call them before you say anything");
    // The note rides with the user's message and strips back off with the rest of Rye's context.
    expect(stripTurnContext(attachTurnContext("what's two plus two", block))).toBe("what's two plus two");
  });

  test("a turn without the flag has no voice note", () => {
    expect(buildTurnContext({ now, timeZone: "UTC", notes: ["note"] })).not.toContain(VOICE_NOTE);
    expect(buildTurnContext({ now, timeZone: "UTC", voice: false })).not.toContain("voice mode");
  });

  test("only a literal true makes a voice request", () => {
    expect(isVoiceRequest({ voice: true })).toBe(true);
    for (const voice of [undefined, "true", 1, "yes", null, false]) expect(isVoiceRequest({ voice })).toBe(false);
  });
});

describe("speakableText", () => {
  test("plain sentences pass through", () => {
    expect(speakableText("Two plus two is four.")).toBe("Two plus two is four.");
  });

  test("headings, emphasis, inline code and links become plain words", () => {
    const md = "## Status\n\nThe **orders** service is *fine*; see [the dashboard](https://grafana.example/d/1) and `orders_v2`.";
    expect(speakableText(md)).toBe("Status. The orders service is fine; see the dashboard and orders_v2.");
  });

  test("snake_case words keep their underscores", () => {
    expect(speakableText("Check order_items and user_id.")).toBe("Check order_items and user_id.");
  });

  test("lists become sentences", () => {
    expect(speakableText("Found three things:\n\n- the queue is backed up\n- workers restarted\n1. retry the job")).toBe(
      "Found three things: the queue is backed up. workers restarted. retry the job.",
    );
  });

  test("code blocks and tables are left out with one short note each", () => {
    const md = [
      "Here's what I found.",
      "",
      "| host | status |",
      "| --- | --- |",
      "| a | up |",
      "| b | down |",
      "",
      "```sql",
      "select 1;",
      "select 2;",
      "```",
      "",
      "One host is down.",
    ].join("\n");
    expect(speakableText(md)).toBe("Here's what I found. One host is down. I've put a table in the chat. I've put the code in the chat.");
  });

  test("an unclosed code block is dropped to the end", () => {
    expect(speakableText("Run this:\n\n```bash\nls -la\nrm x")).toBe("Run this: I've put the code in the chat.");
  });

  test("charts and diagrams get their own note", () => {
    expect(speakableText("Tokens by day:\n\n```chart\n{}\n```")).toBe("Tokens by day: I've put a chart in the chat.");
    expect(speakableText("```mermaid\ngraph TD\n```")).toBe("I've put a diagram in the chat.");
  });

  test("emoji, bare URLs, images, Rye markers and tags are not read", () => {
    expect(speakableText("Done ✅ 🎉 ![chart](x.png) see https://example.com/a?b=1 [rye:artifact:abc] @gleep")).toBe(
      "Done see a link gleep",
    );
    expect(speakableText("Follow [[sop:12|Restart the worker]].")).toBe("Follow Restart the worker.");
  });

  test("a reply that is only JSON isn't read out", () => {
    expect(speakableText('{"name": "result_query_tool", "parameters": {"id": "x"}}')).toBe("I've put the code in the chat.");
    // Llama 3.1 writing a tool call as text, not even valid JSON.
    expect(speakableText(`{"name": "ask_user_tool", "parameters": {"options": "['a', 'b'], prompt_type": "choice"}}`)).toBe("I've put the code in the chat.");
    expect(speakableText('<|python_tag|>{"name": "x"}')).toBe("I've put the code in the chat.");
    expect(speakableText('I have enough information.\n{"name": "remember_tool", "parameters": {"key": "math"}}')).toBe(
      "I have enough information. I've put the code in the chat.",
    );
    expect(speakableText("[Note] the job ran twice.")).toBe("[Note] the job ran twice.");
  });

  test("quotes and rules", () => {
    expect(speakableText("> The error says timeout\n\n---\n\nSo it timed out")).toBe("The error says timeout. So it timed out");
  });
});

describe("splitSentences", () => {
  test("one piece per sentence", () => {
    expect(splitSentences("It's four. Anything else? Sure!")).toEqual(["It's four.", "Anything else?", "Sure!"]);
  });

  test("abbreviations and decimals don't end a sentence", () => {
    expect(splitSentences("Use e.g. the replica. It took 3.5 seconds.")).toEqual(["Use e.g. the replica.", "It took 3.5 seconds."]);
  });

  test("long sentences are cut at a clause, and the first piece is kept short", () => {
    const long = "The orders service on production has been slow since about nine this morning, mostly on the checkout path, and the database shows lock waits on the payments table that line up with the deploy.";
    const pieces = splitSentences(long, 120, 80);
    expect(pieces.length).toBeGreaterThan(1);
    expect(pieces[0].length).toBeLessThanOrEqual(80);
    for (const p of pieces.slice(1)) expect(p.length).toBeLessThanOrEqual(120);
    expect(pieces.join(" ").replace(/\s+/g, " ")).toBe(long);
  });

  test("empty text has no pieces", () => {
    expect(splitSentences("  ")).toEqual([]);
  });
});

describe("prompt speech", () => {
  test("an approval drops its arguments and says what can be answered", () => {
    const said = promptSpeech(
      {
        type: "choice",
        question: 'Allow the agent to run `search` from MCP server "docs"?\n\nArguments: {"q":"x"}',
        options: ["Allow once", "Allow this tool for this session", "Deny"],
      },
      true,
    );
    expect(said).toBe('Allow the agent to run search from MCP server "docs"? Allow once, allow for this session, or deny?');
  });

  test("a question with a few options reads them; with many, only the question", () => {
    expect(promptSpeech({ type: "choice", question: "Which environment?", options: ["staging", "prod"] }, false)).toBe(
      "Which environment? staging or prod?",
    );
    const many = ["a", "b", "c", "d", "e"];
    expect(promptSpeech({ type: "choice", question: "Which one?", options: many }, false)).toBe("Which one?");
    expect(promptSpeech({ type: "text", question: "What's the **order id**?" }, false)).toBe("What's the order id?");
  });

  test("the tool-round pause", () => {
    expect(pauseSpeech(10)).toBe("I've done ten steps so far. Want me to keep going?");
    expect(pauseSpeech(25)).toBe("I've done 25 steps so far. Want me to keep going?");
  });
});

describe("matchApproval", () => {
  const mcp = ["Allow once", "Allow this tool for this session", "Deny"];
  const readOnly = ["Allow once", "Allow this tool for this session", "Allow read-only tools from this server for this session", "Deny"];
  const code = ["Allow once", 'Allow "bun add *" for this session', "Deny"];
  const pick = (said: string, options = mcp) => {
    const m = matchApproval(said, options);
    return m.kind === "option" ? m.option : "unclear";
  };

  test("yes, allow and sure allow once", () => {
    for (const said of ["Yes.", "yeah", "Allow it", "sure", "OK go ahead", "allow once", "Yes please."]) expect(pick(said)).toBe("Allow once");
  });

  test("always and for this session pick the session option", () => {
    expect(pick("always")).toBe("Allow this tool for this session");
    expect(pick("Yes, for this session.")).toBe("Allow this tool for this session");
    expect(pick("allow it for the whole session", code)).toBe('Allow "bun add *" for this session');
    expect(pick("always", readOnly)).toBe("Allow this tool for this session");
    expect(pick("allow read only tools", readOnly)).toBe("Allow read-only tools from this server for this session");
  });

  test("no, deny and don't deny", () => {
    for (const said of ["No.", "deny", "don't", "Don't allow that", "nope", "no, stop"]) expect(pick(said)).toBe("Deny");
    expect(pick("no", ["Add MCP server", "Cancel"])).toBe("Cancel");
    expect(pick("yes add it", ["Add MCP server", "Cancel"])).toBe("Add MCP server");
  });

  test("mixed or unrelated answers are unclear", () => {
    for (const said of ["no wait yes", "what does it do", "", "hmm", "yes but never always"]) expect(pick(said)).toBe("unclear");
    // Asking for a session approval where there is none.
    expect(pick("always", ["Allow once", "Deny"])).toBe("unclear");
  });
});

describe("matchChoice", () => {
  test("by the option's words, position, or a yes/no to a two-way choice", () => {
    expect(matchChoice("Staging.", ["staging", "production"])).toBe("staging");
    expect(matchChoice("let's use production please", ["staging", "production"])).toBe("production");
    expect(matchChoice("the second one", ["staging", "production"])).toBe("production");
    expect(matchChoice("option 1", ["staging", "production"])).toBe("staging");
    expect(matchChoice("yes", ["Start", "Cancel"])).toBe("Start");
    expect(matchChoice("no thanks", ["Start", "Cancel"])).toBe("Cancel");
  });

  test("anything else goes as typed", () => {
    expect(matchChoice("whichever is less busy", ["staging", "production"])).toBeUndefined();
    expect(matchChoice("both staging and production", ["staging", "production"])).toBeUndefined();
  });
});

describe("spoken commands", () => {
  test("stop or cancel alone", () => {
    for (const said of ["Stop.", "cancel", "stop it", "Okay, stop.", "cancel that please"]) expect(isStopCommand(said)).toBe(true);
    for (const said of ["stop the orders service", "don't stop", "cancel my last order", "why did it stop"]) expect(isStopCommand(said)).toBe(false);
  });

  test("yes to keep going", () => {
    for (const said of ["Yes.", "keep going", "Sure, go ahead.", "continue please"]) expect(isContinueReply(said)).toBe(true);
    for (const said of ["yes but check staging first", "no"]) expect(isContinueReply(said)).toBe(false);
  });

  test("an echo of what Rye just said is recognised", () => {
    const spoken = "The orders service has been slow since nine this morning.";
    expect(isLikelyEcho("orders service has been slow since nine", spoken)).toBe(true);
    expect(isLikelyEcho("what about the payments service", spoken)).toBe(false);
    expect(isLikelyEcho("yes", spoken)).toBe(false);
  });
});
