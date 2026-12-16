import { Command } from "commander";
import chalk from "chalk";
import inquirer from "inquirer";
import ora, { type Ora } from "ora";
import * as readline from "node:readline";
import { piiEnvDefaultOn, type PiiChatState, type PiiSettings } from "@rye/shared";
import { apiJson, fetchToolTitles, streamChat, webUrlOf, type ChatRequest, type ContextRef } from "../agent.js";
import { getEffectiveAgentUrl } from "../config.js";
import { EXIT, requireServer } from "../output.js";
import { isApproval, JsonEvents, promptLine, runExchange, type ChatIO, type ExchangeResult, type LinkOptions, type Prompt } from "../render.js";
import { CLI_SLASH_COMMANDS, onOff, readSlash, slashHelp } from "../slash.js";
import { findNote } from "../notes.js";
import { messageUrl, openAddress, systemOpener } from "../links.js";
import { findSop } from "./sop.js";
import { findTask } from "./task.js";
import { agentNames, chatLines, chatOfSession, chatToContinue, pickChat, type ChatRecord } from "./chats.js";

/** How many earlier messages are printed when a chat is continued. */
const HISTORY_SHOWN = 6;

const OWN_ANSWER = "\u0000own";
const SKIP = "\u0000skip";

/** Ctrl+C inside an inquirer prompt. */
function isPromptExit(err: unknown): boolean {
  return err instanceof Error && (err.name === "ExitPromptError" || err.name === "AbortPromptError");
}

/** Answers the agent's question or an approval in the terminal; null leaves it open. */
async function answerInTerminal(prompt: Prompt, signal?: AbortSignal): Promise<string | null> {
  // A live prompt is closed by the server or the run's end: its question goes away (AbortPromptError).
  const ask = signal ? inquirer.createPromptModule({ signal }) : inquirer.prompt;
  const typed = async (message: string): Promise<string | null> => {
    const { a } = await ask<{ a: string }>([{ type: "input", name: "a", message }]);
    return a.trim() || null;
  };
  const question = promptLine(prompt);
  try {
    if (prompt.type === "text") return await typed(`${question} ${chalk.dim("(Enter to skip)")}`);
    const options = prompt.type === "yesno" ? ["Yes", "No"] : prompt.options;
    const approval = isApproval(prompt);
    if (prompt.multiSelect) {
      const { picked } = await ask<{ picked: string[] }>([
        { type: "checkbox", name: "picked", message: `${question} ${chalk.dim("(Space to pick, Enter to send)")}`, choices: options },
      ]);
      if (picked.length > 0) return picked.join(", ");
      return await typed(`Your own answer ${chalk.dim("(Enter to skip)")}`);
    }
    const extra = [
      ...(approval ? [] : [{ name: chalk.dim("Type my own answer…"), value: OWN_ANSWER }]),
      { name: chalk.dim(prompt.live ? "Leave it (the call is refused when the subagent's time runs out)" : "Answer later"), value: SKIP },
    ];
    const { pick } = await ask<{ pick: string }>([
      {
        type: "select",
        name: "pick",
        message: approval ? chalk.yellow(question) : question,
        choices: [...options.map((o) => ({ name: o, value: o })), ...extra],
      },
    ]);
    if (pick === SKIP) return null;
    if (pick === OWN_ANSWER) return await typed("Your answer:");
    return pick;
  } catch (err) {
    if (isPromptExit(err)) return null;
    throw err;
  }
}

async function confirmContinue(pause: { message: string; rounds?: number }): Promise<boolean> {
  try {
    const { go } = await inquirer.prompt<{ go: boolean }>([
      { type: "confirm", name: "go", message: `${pause.message} Continue?`, default: true },
    ]);
    return go;
  } catch (err) {
    if (isPromptExit(err)) return false;
    throw err;
  }
}

/** One line from the terminal, with up-arrow history; null on Ctrl+C or Ctrl+D. */
function readMessage(question: string, history: string[]): Promise<string | null> {
  return new Promise((resolve) => {
    const rl = readline.createInterface({ input: process.stdin, output: process.stdout, terminal: true, history: [...history], historySize: 200 });
    let settled = false;
    const settle = (value: string | null) => {
      if (settled) return;
      settled = true;
      rl.close();
      resolve(value);
    };
    rl.on("SIGINT", () => settle(null));
    rl.on("close", () => settle(null));
    rl.question(question, (answer) => settle(answer));
  });
}

/** Lines from piped stdin, one at a time. */
function pipedLines(): () => Promise<string | null> {
  const rl = readline.createInterface({ input: process.stdin, terminal: false });
  const it = rl[Symbol.asyncIterator]();
  return async () => {
    const next = await it.next();
    return next.done ? null : next.value;
  };
}

function terminalIO(interactive: boolean, links: LinkOptions): ChatIO {
  // A terminal that reports no width (some ptys) makes ora clear lines forever: no spinner there.
  const spinner: Ora | null =
    process.stderr.isTTY && (process.stderr.columns ?? 0) > 0 ? ora({ stream: process.stderr, discardStdin: false }) : null;
  return {
    write: (s) => process.stdout.write(s),
    links,
    busy: (text) => {
      if (!spinner) return;
      if (text === null) {
        if (spinner.isSpinning) spinner.stop();
      } else {
        spinner.text = chalk.dim(text);
        if (!spinner.isSpinning) spinner.start();
      }
    },
    // Without a terminal nothing can be picked: the question is printed and left open for the next line.
    answer: interactive
      ? answerInTerminal
      : async (p) => {
          const options = p.type === "yesno" ? ["Yes", "No"] : p.options;
          process.stdout.write(`${chalk.yellow("?")} ${promptLine(p)}${options.length ? chalk.dim(` [${options.join(" | ")}]`) : ""}\n`);
          return null;
        },
    continueAfterPause: interactive
      ? confirmContinue
      : async (pause) => {
          process.stdout.write(`${chalk.yellow(pause.message)}\n`);
          return false;
        },
    onInterrupt: (stop) => {
      const handler = () => stop();
      process.on("SIGINT", handler);
      return () => process.off("SIGINT", handler);
    },
  };
}

/** Where the chat is: its id, how to continue it and its web address; a session only the CLI knows by its id. */
function footer(where: { sessionId?: string; chatId?: string }, webUrl: string | undefined, stream: "out" | "err" = "out"): void {
  let line: string;
  if (where.chatId) {
    line = chalk.dim(`Chat ${where.chatId}. Continue it with: rye chat --chat ${where.chatId}${webUrl ? ` · ${messageUrl(webUrl, where.chatId)}` : ""}`);
  } else if (where.sessionId) {
    line = chalk.dim(`Session ${where.sessionId}. Pick it up again with: rye chat -s ${where.sessionId}`);
  } else return;
  if (stream === "err") console.error(line);
  else console.log(line);
}

/** A chat's waiting question, as the terminal asks it. */
function storedPrompt(chat: ChatRecord): Prompt | null {
  const p = chat.pendingPrompt;
  if (!p) return null;
  return { type: p.type, question: p.question, options: p.options ?? [], multiSelect: p.multiSelect === true, ...(p.pii ? { pii: p.pii } : {}) };
}

/** The exit code an exchange ends with (cli.md §8): 0 finished, 1 error or stopped, 2 waiting on you. */
function exitCodeOf(result: { error?: string; stopped?: boolean; waiting?: string }): number {
  if (result.error || result.stopped) return EXIT.error;
  return result.waiting ? EXIT.waiting : EXIT.ok;
}

/** The environment a new message runs in: the one asked for, else the server's active one. */
async function envKeyOf(env: string | undefined): Promise<string> {
  if (env) return env;
  return (await apiJson<{ key: string }>("/env/active").catch(() => ({ key: "default" }))).key;
}

/**
 * Whether the chat is in PII mode: its own switch once it has a session, else what its first message will ask for,
 * else its environment's default. Null when the server has no PII mode.
 */
async function piiState(sessionId: string | undefined, choice: boolean | undefined, env: string | undefined): Promise<boolean | null> {
  try {
    const envKey = await envKeyOf(env);
    if (sessionId) return (await apiJson<PiiChatState>(`/pii/chat/${encodeURIComponent(sessionId)}?env=${encodeURIComponent(envKey)}`)).enabled;
    if (choice !== undefined) return choice;
    const { settings } = await apiJson<{ settings: PiiSettings }>("/pii/");
    return piiEnvDefaultOn(settings.defaults ?? {}, envKey);
  } catch {
    return null;
  }
}

/**
 * One request in a mode for scripts: `--json` (the CLI's own events, `JsonEvents`), `--raw` (the server's events as
 * they are) or plain text (only the reply, for a pipe). Nothing is answered: a question or the pause ends it with
 * exit 2.
 */
async function scriptedRun(body: ChatRequest, mode: "json" | "raw" | "text", titles: Map<string, string>, webUrl: string | undefined): Promise<never> {
  const events = new JsonEvents(titles);
  const controller = new AbortController();
  process.on("SIGINT", () => controller.abort());
  const line = (value: unknown) => process.stdout.write(`${JSON.stringify(value)}\n`);
  let failed = false;
  let lastText = "";
  try {
    for await (const ev of streamChat(body, controller.signal)) {
      if (mode === "raw") line(ev);
      for (const out of events.map(ev)) {
        if (mode === "json") line(out);
        else if (mode === "text") {
          if (out.type === "reply") {
            process.stdout.write(`${lastText ? "\n" : ""}${out.text.trimEnd()}\n`);
            lastText = out.text;
          } else if (out.type === "question") process.stderr.write(`? ${out.question}${out.options.length ? ` [${out.options.join(" | ")}]` : ""}\n`);
          else if (out.type === "paused") process.stderr.write(`${out.message}\n`);
          else if (out.type === "error") process.stderr.write(chalk.red(`Error: ${out.message}\n`));
        }
      }
    }
    if (!events.ended) {
      failed = true;
      for (const out of events.closed()) if (mode === "json") line(out);
      if (mode !== "json") process.stderr.write(chalk.yellow("The reply stream closed before it finished.\n"));
    }
  } catch (err) {
    failed = true;
    const message = controller.signal.aborted ? "Stopped." : err instanceof Error ? err.message : String(err);
    if (mode === "json") line({ type: "error", message });
    else process.stderr.write(chalk.red(`Error: ${message}\n`));
  }
  const { sessionId, chatId, waiting } = events.state;
  if (waiting) footer({ sessionId, chatId }, webUrl, "err");
  process.exit(exitCodeOf({ error: failed || events.ended === "error" ? "error" : undefined, waiting }));
}

interface ChatOpts {
  chat?: string;
  last?: boolean;
  session?: string;
  model?: string;
  env?: string;
  pii?: boolean;
  json?: boolean;
  raw?: boolean;
  steps?: boolean;
}

export const chatCommand = new Command("chat")
  .description(
    "Chat with Rye. With a message, sends it, answers any question the agent asks, and exits; without one, starts an interactive chat.",
  )
  .argument("[message...]", "a message to send once (quote it, or it is joined with spaces)")
  .option("-c, --chat <chat>", "continue a chat from the list: its id, its address (/c/<id>), or words of its title")
  .option("-l, --last", "continue the most recently updated chat")
  .option("-s, --session <id>", "continue a session by its id (its chat, when it has one)")
  .option("-m, --model <id>", "the model to use (default: the server's)")
  .option("-e, --env <key>", "the environment to run in (default: the server's active one)")
  .option("--pii", "a new chat starts in PII mode")
  .option("--no-pii", "a new chat starts with PII mode off")
  .option("--json", "with a message: print the CLI's events as JSON lines (session, text, step, step_result, question, paused, reply, usage, done, error)")
  .option("--raw", "with a message: print the server's own events unchanged (internal: they may change)")
  .option("--steps", "with a message and output to a pipe: print the steps and usage too, not only the reply")
  .addHelpText(
    "after",
    `
In a chat: type /help for the commands (/goal, /sop, /task, /note, /chat, /pii,
/model, /env, /new, /continue, /session, /open, /exit). "exit" or Ctrl+D leaves,
and Ctrl+C stops a reply that is running. A question or approval from the agent
is asked in the terminal; after the tool-round pause you are asked whether to go on.

Chats are saved in the web app's chat list, and a chat can go back and forth
between the terminal and the browser. What a terminal can't draw (a chart, a
diagram, a wide table, a file the agent wrote) is a link to that message there.

Exit codes: 0 finished, 1 error or stopped, 2 waiting on you (a question or the
pause: the chat id is on stderr), 3 no server.`,
  )
  .action(async (words: string[], opts: ChatOpts) => {
    const health = await requireServer();
    const titles = await fetchToolTitles();
    const webUrl = webUrlOf(health);
    const links: LinkOptions = { ...(webUrl ? { webUrl } : {}), columns: process.stdout.columns || 100 };
    const base: { model?: string; env?: string } = { ...(opts.model ? { model: opts.model } : {}), ...(opts.env ? { env: opts.env } : {}) };
    const interactive = Boolean(process.stdin.isTTY && process.stdout.isTTY);
    let sessionId: string | undefined = opts.session;
    // The chat in the list this conversation is saved into: the one named, the session's, else one the first
    // message makes. A session only the CLI knows (from before chat sync) stays unsaved.
    let chatId: string | undefined;
    let unsaved = false;
    let lastLink: string | undefined;
    let continued: ChatRecord | null = null;
    try {
      if (opts.chat !== undefined || opts.last) {
        if (opts.session) throw new Error("Use --chat or --session, not both.");
        continued = await chatToContinue(opts.last ? undefined : opts.chat);
        chatId = continued.id;
        sessionId = continued.sessionId || undefined;
      } else if (sessionId) {
        const chat = await chatOfSession(sessionId);
        if (chat) chatId = chat.id;
        else unsaved = true;
      }
    } catch (err) {
      console.error(chalk.red(`✗ ${err instanceof Error ? err.message : String(err)}`));
      process.exit(EXIT.error);
    }
    /** Where a request goes: the chat (saved by the server), or a session only the CLI knows. */
    const target = (): Partial<ChatRequest> => (unsaved ? {} : { save: true, ...(chatId ? { chat_id: chatId } : {}) });
    const remember = (r: { chatId?: string; lastLink?: string }) => {
      if (r.chatId && !unsaved) chatId = r.chatId;
      if (r.lastLink) lastLink = r.lastLink;
    };
    /** The chat's last messages, then its waiting question (asked at once in a terminal). */
    const printHistory = async (chat: ChatRecord) => {
      const from = Math.max(0, chat.messages.length - HISTORY_SHOWN);
      console.log(chalk.bold(chat.title || "Untitled") + chalk.dim(` · ${chat.id}${webUrl ? ` · ${messageUrl(webUrl, chat.id)}` : ""}`));
      if (from > 0) console.log(chalk.dim(`${from} earlier message${from === 1 ? "" : "s"} (rye chats show ${chat.id} --all)`));
      for (const line of chatLines(chat.messages, titles, await agentNames(), from)) console.log(line);
      console.log(chalk.dim("─".repeat(Math.min(60, process.stdout.columns ?? 60))));
    };
    // The first message of a new chat carries its PII mode; a chat with a session is switched through its route.
    let piiChoice: boolean | undefined = opts.pii;
    if (sessionId && piiChoice !== undefined) {
      await apiJson(`/pii/chat/${encodeURIComponent(sessionId)}`, { method: "PUT", json: { enabled: piiChoice } }).catch(() => {});
      piiChoice = undefined;
    }
    const firstFields = (): Partial<ChatRequest> => (!sessionId && piiChoice !== undefined ? { pii: piiChoice } : {});

    // One message, then exit: for scripts and quick questions.
    const oneShot = words.join(" ").trim();
    if (!oneShot && (opts.json || opts.raw)) {
      console.error(chalk.red("✗ --json and --raw need a message: rye chat --json \"…\""));
      process.exit(EXIT.error);
    }
    if (oneShot) {
      const body: ChatRequest = { message: oneShot, session_id: sessionId, ...base, ...firstFields(), ...target() };
      if (opts.json || opts.raw) await scriptedRun(body, opts.raw ? "raw" : "json", titles, webUrl);
      if (!process.stdout.isTTY && !opts.steps) await scriptedRun(body, "text", titles, webUrl);
      const result = await runExchange(body, terminalIO(interactive, links), titles);
      footer({ sessionId: result.sessionId, chatId: unsaved ? undefined : (result.chatId ?? chatId) }, webUrl, result.waiting ? "err" : "out");
      process.exit(exitCodeOf(result));
    }

    const io = terminalIO(interactive, links);
    const header = async () => {
      const pii = await piiState(sessionId, piiChoice, base.env);
      const model = base.model ?? health.model;
      console.log(
        chalk.bold.cyan("\nRye") +
          chalk.dim(
            ` · ${model ?? "server default"}${health.provider && !base.model ? ` (${health.harness === "claude" ? "claude harness" : health.provider})` : ""}` +
              `${base.env ? ` · env ${base.env}` : ""}${pii === true ? " · PII mode on" : pii === false ? " · PII mode off" : ""} · ${getEffectiveAgentUrl()}`,
          ),
      );
    };
    await header();
    if (continued) await printHistory(continued);
    else if (unsaved) console.log(chalk.dim(`Continuing session ${sessionId} (not in the chat list: its turns aren't saved there)`));
    else if (chatId) console.log(chalk.dim(`Continuing chat ${chatId}`));
    console.log(chalk.dim('Type a message and press Enter. /help lists commands; "exit" or Ctrl+D leaves, Ctrl+C stops a reply.\n'));

    const history: string[] = [];
    const nextLine = interactive ? null : pipedLines();
    let last: ExchangeResult | null = null;
    let refs: Array<{ ref: ContextRef; label: string }> = [];
    const say = (text: string) => console.log(chalk.dim(text));
    /** One exchange, then the chat, session and last link it left. */
    const send = async (body: ChatRequest): Promise<ExchangeResult> => {
      const result = await runExchange(body, io, titles);
      if (result.sessionId && !sessionId) piiChoice = undefined;
      sessionId = result.sessionId ?? sessionId;
      remember(result);
      console.log(chalk.dim("─".repeat(Math.min(60, process.stdout.columns ?? 60))));
      return result;
    };

    // A continued chat waiting on a question: asked at once (an answer is the next message, as in the web app).
    const waiting = continued ? storedPrompt(continued) : null;
    if (waiting) {
      const answer = await io.answer(waiting);
      if (answer !== null) last = await send({ message: answer, session_id: sessionId, ...base, ...target() });
      else say("The question is still open: your next message answers it.");
    }

    /** A command the CLI answers itself; true to leave the chat. */
    const runCommand = async (does: string, arg: string): Promise<boolean> => {
      switch (does) {
        case "help":
          for (const l of slashHelp(CLI_SLASH_COMMANDS)) console.log(`  ${l}`);
          say("  A line starting with a space is sent as text, even if it starts with /.");
          return false;
        case "exit":
          return true;
        case "session":
          if (!sessionId) say("No chat yet: it starts with your first message.");
          else if (chatId) say(`Chat ${chatId} · session ${sessionId}${webUrl ? ` · ${messageUrl(webUrl, chatId)}` : ""}`);
          else say(`Session ${sessionId} (not in the chat list)`);
          return false;
        case "open": {
          const address = openAddress({ webUrl, chatId: unsaved ? undefined : chatId, lastLink }, arg);
          if ("error" in address) {
            say(unsaved && webUrl ? "This session isn't in the chat list, so it has no web address." : address.error);
            return false;
          }
          try {
            await systemOpener(address.url);
            say(`Opened ${address.url}`);
          } catch {
            say(`Couldn't open a browser. The address: ${address.url}`);
          }
          return false;
        }
        case "new":
          sessionId = undefined;
          chatId = undefined;
          unsaved = false;
          lastLink = undefined;
          piiChoice = opts.pii;
          last = null;
          refs = [];
          say("New chat.");
          await header();
          return false;
        case "model":
          if (arg) base.model = arg;
          say(`Model: ${base.model ?? `${health.model ?? "the server's default"} (the server's default)`}`);
          return false;
        case "env": {
          const envs = await apiJson<Array<{ key: string; name: string; isActive: boolean }>>("/env/");
          if (arg) {
            const env = envs.find((e) => e.key === arg) ?? envs.find((e) => e.name.toLowerCase() === arg.toLowerCase());
            if (!env) {
              say(`No environment "${arg}". There are: ${envs.map((e) => e.key).join(", ")}.`);
              return false;
            }
            base.env = env.key;
          }
          say(`Environment: ${base.env ?? `${envs.find((e) => e.isActive)?.key ?? "default"} (the server's active one)`}${arg ? "" : ` · all: ${envs.map((e) => e.key).join(", ")}`}`);
          return false;
        }
        case "pii": {
          if (arg) {
            const on = onOff(arg);
            if (on === null) {
              say("Say /pii on or /pii off.");
              return false;
            }
            if (sessionId) await apiJson(`/pii/chat/${encodeURIComponent(sessionId)}`, { method: "PUT", json: { enabled: on, ...(base.env ? { env: base.env } : {}) } });
            else piiChoice = on;
          }
          const state = await piiState(sessionId, piiChoice, base.env);
          say(state === null ? "PII mode isn't available on this server." : `PII mode is ${state ? "on" : "off"} for this chat${!sessionId && arg ? " (from its first message)" : ""}.`);
          return false;
        }
        case "continue":
          return false;
        case "sop": {
          if (!arg) return say("Which SOP? /sop <id or title words> (rye sop list shows them)."), false;
          const sop = await findSop(arg);
          refs.push({ ref: { type: "sop", id: sop.id }, label: `SOP "${sop.title}"` });
          break;
        }
        case "task": {
          if (!arg) return say("Which task? /task T-12."), false;
          const task = await findTask(arg);
          refs.push({ ref: { type: "task", id: task.id }, label: `T-${task.number} ${task.title}` });
          break;
        }
        case "note": {
          if (!arg) return say("Which note? /note <name or path>."), false;
          const lookup = findNote(await apiJson("/notes/tree"), arg);
          if (!lookup.found) {
            say(`No note called "${arg}".${lookup.close.length ? ` Close: ${lookup.close.join(", ")}` : ""}`);
            return false;
          }
          refs.push({ ref: { type: "note", path: lookup.found }, label: `note ${lookup.found}` });
          break;
        }
        case "chat": {
          if (!arg) return say("Which chat? /chat <id or title words> (rye chats lists them)."), false;
          const chat = pickChat(await apiJson("/chat/history?summary=1"), arg);
          refs.push({ ref: { type: "chat", id: chat.id }, label: `chat "${chat.title}"` });
          break;
        }
      }
      say(`Attached ${refs[refs.length - 1].label}: it goes with your next message.`);
      return false;
    };

    while (true) {
      const line = nextLine ? await nextLine() : await readMessage(chalk.bold.green("You: "), history);
      if (line === null) break;
      let message = line.trim();
      if (!message) continue;
      if (/^(exit|quit)$/i.test(message)) break;
      if (interactive && history[0] !== message) history.unshift(message);
      if (!interactive) console.log(chalk.bold.green("You: ") + message);

      // A line starting with a space is text, even when it starts with "/".
      const slash = line.startsWith(" ") ? { kind: "text" as const } : readSlash(message);
      let resume = false;
      if (slash.kind === "unknown") {
        const like = slash.suggestions.map((c) => `/${c.name}`).join(", ");
        say(`No command /${slash.name}.${like ? ` Did you mean ${like}?` : ""} /help lists them; start the line with a space to send it as text.`);
        continue;
      }
      if (slash.kind === "cli") {
        if (slash.does === "continue") {
          if (last?.waiting !== "pause") {
            say("Nothing is paused.");
            continue;
          }
          resume = true;
        } else {
          let leave = false;
          try {
            leave = await runCommand(slash.does, slash.arg);
          } catch (err) {
            console.log(chalk.red(`✗ ${err instanceof Error ? err.message : String(err)}`));
          }
          if (leave) break;
          continue;
        }
      }
      // "continue" typed as a word after the pause, as before.
      if (!resume && last?.waiting === "pause" && /^continue$/i.test(message)) resume = true;
      if (resume) message = "";

      const references = refs.map((r) => r.ref);
      last = await send(
        resume
          ? { continue: true, session_id: sessionId, ...base, ...target() }
          : { message, session_id: sessionId, ...base, ...firstFields(), ...target(), ...(references.length ? { references } : {}) },
      );
      if (!resume) refs = [];
    }
    console.log();
    footer({ sessionId, chatId: unsaved ? undefined : chatId }, webUrl);
    process.exit(EXIT.ok);
  });
