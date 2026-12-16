import { Command } from "commander";
import chalk from "chalk";
import { readFileSync } from "node:fs";
import {
  TASK_GROUP_LABELS,
  TASK_STATUS_LABELS,
  formatTaskRef,
  groupTasks,
  isLiveRun,
  type Task,
  type TaskComment,
  type TaskCommentPage,
  type TaskLink,
  type TaskListResponse,
  type TaskParse,
  type TaskWhen,
} from "@rye/shared";
import { ApiError, apiJson } from "../agent.js";
import { action, printJson, readStdin } from "../output.js";
import {
  assigneeName,
  listGroups,
  parseAssignee,
  parseLinkFlag,
  parsePriority,
  parseStatus,
  taskLine,
  taskNumberOf,
  whenText,
  type AgentEntry,
  type TaskContext,
} from "../tasks.js";

/** `rye task`: the Tasks page from the terminal (docs/design/cli.md §5). Every write is the user's, as in the web app. */

const collect = (value: string, previous: string[]) => [...previous, value];

async function agentsList(): Promise<AgentEntry[]> {
  return apiJson<AgentEntry[]>("/agents/").catch(() => []);
}

async function context(timeZone?: string): Promise<TaskContext & { agentList: AgentEntry[] }> {
  const [profile, agentList] = await Promise.all([
    apiJson<{ timeZone?: string; timeFormat?: string }>("/profile/").catch(() => ({}) as { timeZone?: string; timeFormat?: string }),
    agentsList(),
  ]);
  return {
    timeZone: timeZone || profile.timeZone || Intl.DateTimeFormat().resolvedOptions().timeZone,
    hour12: profile.timeFormat === "12h" ? true : profile.timeFormat === "24h" ? false : undefined,
    agents: new Map(agentList.map((a) => [a.id, a.name])),
    agentList,
    now: Date.now(),
  };
}

/** The task a number names (`GET /tasks/number/:n`, which reaches one closed long ago too). */
export async function findTask(ref: string): Promise<Task> {
  const number = taskNumberOf(ref);
  try {
    return (await apiJson<{ task: Task }>(`/tasks/number/${number}`)).task;
  } catch (err) {
    if (err instanceof ApiError && err.status === 404) throw new Error(`There is no task ${formatTaskRef(number)}.`);
    throw err;
  }
}

async function readWhen(text: string, field: "due" | "remind"): Promise<TaskWhen | null> {
  if (/^(none|clear|-)$/i.test(text.trim())) return null;
  const { when } = await apiJson<{ when: TaskWhen | null }>("/tasks/parse", { method: "POST", json: { line: text, field } });
  if (!when) throw new Error(`Can't read "${text}" as a ${field === "due" ? "due date" : "reminder time"} (try "friday", "dec 31" or "tomorrow 3pm").`);
  return when;
}

async function notesFrom(opts: { notes?: string; notesFile?: string }): Promise<string | undefined> {
  if (opts.notesFile !== undefined) return opts.notesFile === "-" ? readStdin() : readFileSync(opts.notesFile, "utf8");
  if (opts.notes === "-") return readStdin();
  return opts.notes;
}

interface FieldFlags {
  notes?: string;
  notesFile?: string;
  due?: string;
  remind?: string;
  priority?: string;
  label: string[];
  assignee?: string;
  link: string[];
}

/** The fields the flags set, read and checked before anything is sent. */
async function fieldsFrom(opts: FieldFlags, agents: AgentEntry[]): Promise<Record<string, unknown>> {
  const fields: Record<string, unknown> = {};
  const notes = await notesFrom(opts);
  if (notes !== undefined) fields.notes = notes;
  if (opts.due !== undefined) {
    const when = await readWhen(opts.due, "due");
    fields.dueAt = when?.at ?? null;
    if (when) fields.dueAllDay = when.allDay;
  }
  if (opts.remind !== undefined) fields.remindAt = (await readWhen(opts.remind, "remind"))?.at ?? null;
  if (opts.priority !== undefined) fields.priority = parsePriority(opts.priority);
  if (opts.label.length) fields.labels = opts.label.map((l) => l.replace(/^#/, "").trim().toLowerCase()).filter(Boolean);
  if (opts.assignee !== undefined) fields.assignee = parseAssignee(opts.assignee, agents);
  if (opts.link.length) fields.links = opts.link.map(parseLinkFlag);
  return fields;
}

/** A run the task just started: said on stderr, since stdout is the task (cli.md §5: the CLI doesn't follow it). */
function runNote(task: Task, ctx: TaskContext): void {
  if (!task.run || !isLiveRun(task.run)) return;
  const chat = task.links.find((l) => l.type === "chat" && l.run !== undefined);
  const who = assigneeName(task.assignee, ctx.agents) ?? "An agent";
  const state = task.run.state === "queued" ? "will start on it when a slot is free" : "is working on it";
  process.stderr.write(chalk.dim(`${who} ${state}${chat ? ` (rye chats show ${chat.ref})` : ""}.\n`));
}

function withFieldFlags(cmd: Command): Command {
  return cmd
    .option("--notes <text>", 'the notes, in Markdown ("-" reads stdin)')
    .option("--notes-file <path>", 'the notes from a file ("-" reads stdin)')
    .option("--due <when>", 'when it is due, in quick add\'s words ("friday", "dec 31 5pm"; "none" clears it)')
    .option("--remind <when>", 'when to remind you ("tomorrow 9am"; "none" clears it)')
    .option("--priority <level>", "none, low, medium, high or urgent")
    .option("--label <label>", "a label (repeat for more)", collect, [])
    .option("--assignee <who>", "me, rye, an agent's @tag, or none (giving it to Rye or an agent starts it)")
    .option("--link <link>", "an http(s) address, chat:<id>, note:<path>, result:<id> or jira:<KEY-1> (repeat for more)", collect, []);
}

const add = withFieldFlags(
  new Command("add")
    .description("Add a task. The text is read like quick add in the app (dates, times, #labels, !priority, @who); flags win over it.")
    .argument("<text...>", 'the task, e.g. "rotate the API key tomorrow 3pm #ops !high"'),
)
  .option("-q, --quiet", "print only the new task's number")
  .option("--json", "print the task as JSON")
  .option("--dry-run", "show how the text is read, and add nothing")
  .action(
    action(async (words: string[], opts: FieldFlags & { quiet?: boolean; json?: boolean; dryRun?: boolean }) => {
      const line = words.join(" ").trim();
      const ctx = await context();
      if (opts.dryRun) {
        const read = await apiJson<TaskParse>("/tasks/parse", { method: "POST", json: { line } });
        if (opts.json) return printJson(read);
        const parts: string[] = [];
        if (read.remindAt !== null) parts.push(`reminds ${whenText(read.remindAt, false, ctx)}`);
        if (read.dueAt !== null) parts.push(`due ${whenText(read.dueAt, read.dueAllDay, ctx)}`);
        for (const l of read.labels) parts.push(`#${l}`);
        if (read.priority !== "none") parts.push(read.priority);
        const who = assigneeName(read.assignee, ctx.agents);
        if (who) parts.push(who);
        console.log(`${chalk.bold(read.title || chalk.red("(no title)"))}${parts.length ? chalk.dim(` · ${parts.join(" · ")}`) : ""}`);
        if (read.past) console.log(chalk.yellow("That time has passed."));
        console.log(chalk.dim("Nothing was added (--dry-run)."));
        return;
      }
      const fields = await fieldsFrom(opts, ctx.agentList);
      const { task } = await apiJson<{ task: Task }>("/tasks/", { method: "POST", json: { line, ...fields } });
      if (opts.json) printJson(task);
      else if (opts.quiet) console.log(formatTaskRef(task));
      else console.log(taskLine(task, ctx));
      runNote(task, ctx);
    }),
  );

const list = new Command("list")
  .alias("ls")
  .description("List tasks as the app's List groups them: overdue, today, tomorrow, this week, later, no date.")
  .option("--mine", "only yours")
  .option("--agents", "only those given to Rye or an agent")
  .option("--unassigned", "only those with nobody on them")
  .option("--today", "only what is overdue or due today")
  .option("--all", "done ones too (the last 30 days)")
  .option("--label <label>", "only those with this label")
  .option("-s, --search <words>", "only those matching these words")
  .option("--json", "print the server's answer as JSON")
  .action(
    action(async (opts: { mine?: boolean; agents?: boolean; unassigned?: boolean; today?: boolean; all?: boolean; label?: string; search?: string; json?: boolean }) => {
      const query = new URLSearchParams({ status: opts.all ? "all" : "open" });
      const assignee = opts.mine ? "me" : opts.agents ? "agents" : opts.unassigned ? "none" : null;
      if (assignee) query.set("assignee", assignee);
      if (opts.label) query.set("label", opts.label.replace(/^#/, ""));
      if (opts.search) query.set("q", opts.search);
      const data = await apiJson<TaskListResponse>(`/tasks/?${query}`);
      if (opts.json) return printJson(data);
      const ctx = await context(data.timeZone);
      const groups = listGroups(groupTasks(data.tasks, ctx.now, ctx.timeZone), opts.today ? "today" : opts.all ? "all" : "open");
      if (groups.length === 0) {
        console.log(chalk.dim(opts.today ? "Nothing due today." : "No tasks."));
        return;
      }
      for (const group of groups) {
        console.log(chalk.bold(`${TASK_GROUP_LABELS[group.id]} ${chalk.dim(String(group.tasks.length))}`));
        for (const task of group.tasks) console.log(`  ${taskLine(task, ctx)}`);
      }
    }),
  );

async function latestComments(task: Task): Promise<TaskComment[]> {
  if (task.comments === 0) return [];
  const page = await apiJson<TaskCommentPage>(`/tasks/${task.id}/comments?limit=5`);
  return page.comments;
}

function linkText(link: TaskLink): string {
  const ref = link.type === "url" ? link.ref : `${link.type}:${link.ref}`;
  return link.title ? `${link.title} ${chalk.dim(`(${ref})`)}` : ref;
}

const show = new Command("show")
  .description("Show a task: its fields, notes, run and latest comments.")
  .argument("<task>", "its number, T-12 (or 12)")
  .option("--json", "print the task (and its latest comments) as JSON")
  .action(
    action(async (ref: string, opts: { json?: boolean }) => {
      const task = await findTask(ref);
      const [ctx, comments] = await Promise.all([context(), latestComments(task)]);
      if (opts.json) return printJson({ task, comments });
      console.log(`${chalk.cyan(formatTaskRef(task))} ${chalk.bold(task.title)}`);
      const row = (label: string, value: string | null | undefined) => {
        if (value) console.log(`  ${chalk.dim(label.padEnd(9))}${value}`);
      };
      row("Status", TASK_STATUS_LABELS[task.status]);
      row("Assignee", assigneeName(task.assignee, ctx.agents));
      row("Priority", task.priority === "none" ? null : task.priority);
      row("Due", task.dueAt === null ? null : whenText(task.dueAt, task.dueAllDay, ctx));
      row("Remind", task.remindAt === null ? null : whenText(task.remindAt, false, ctx));
      row("Labels", task.labels.map((l) => `#${l}`).join(" "));
      const links = task.links.filter((l) => l.run === undefined);
      links.forEach((l, i) => row(i === 0 ? "Links" : "", linkText(l)));
      if (task.run) {
        const chat = task.links.find((l) => l.type === "chat" && l.run === task.run!.id);
        row("Run", `${task.run.state}${chat ? chalk.dim(` · rye chats show ${chat.ref}`) : ""}`);
      }
      if (task.notes.trim()) console.log(`\n${task.notes.trimEnd()}`);
      if (comments.length) {
        const earlier = task.comments - comments.length;
        console.log(chalk.bold(`\nComments ${chalk.dim(String(task.comments))}`) + (earlier > 0 ? chalk.dim(` (latest ${comments.length})`) : ""));
        for (const c of comments) {
          const who = c.author === "user" ? "You" : (assigneeName(c.author, ctx.agents) ?? c.author);
          console.log(`  ${chalk.bold(who)} ${chalk.dim(whenText(c.at, false, ctx) + (c.editedAt ? " · edited" : ""))}`);
          for (const line of c.body.trimEnd().split("\n")) console.log(`    ${line}`);
        }
      }
    }),
  );

const done = new Command("done")
  .description("Mark tasks done.")
  .argument("<tasks...>", "their numbers, T-12 (or 12)")
  .action(
    action(async (refs: string[]) => {
      const ctx = await context();
      for (const ref of refs) {
        const found = await findTask(ref);
        const { task } = await apiJson<{ task: Task }>(`/tasks/${found.id}`, { method: "PATCH", json: { status: "done" } });
        console.log(`${chalk.green("✓")} ${taskLine(task, ctx)}`);
      }
    }),
  );

const edit = withFieldFlags(
  new Command("edit")
    .description("Change a task's fields. Labels and links given are added; --unlabel takes one off.")
    .argument("<task>", "its number, T-12 (or 12)"),
)
  .option("--title <text>", "a new title")
  .option("--status <status>", "open, doing, waiting, done or cancelled")
  .option("--unlabel <label>", "take a label off (repeat for more)", collect, [])
  .option("--json", "print the task as JSON")
  .action(
    action(async (ref: string, opts: FieldFlags & { title?: string; status?: string; unlabel: string[]; json?: boolean }) => {
      const found = await findTask(ref);
      const ctx = await context();
      const fields = await fieldsFrom(opts, ctx.agentList);
      if (opts.title !== undefined) fields.title = opts.title;
      if (opts.status !== undefined) fields.status = parseStatus(opts.status);
      if (fields.labels || opts.unlabel.length) {
        const off = new Set(opts.unlabel.map((l) => l.replace(/^#/, "").toLowerCase()));
        fields.labels = [...new Set([...found.labels, ...((fields.labels as string[] | undefined) ?? [])])].filter((l) => !off.has(l));
      }
      if (fields.links) fields.links = [...found.links, ...(fields.links as TaskLink[])];
      if (Object.keys(fields).length === 0) throw new Error("Nothing to change: give a flag (see rye task edit --help).");
      const { task } = await apiJson<{ task: Task }>(`/tasks/${found.id}`, { method: "PATCH", json: fields });
      if (opts.json) printJson(task);
      else console.log(taskLine(task, ctx));
      if (found.assignee !== task.assignee) runNote(task, ctx);
    }),
  );

const comment = new Command("comment")
  .description("Add a comment to a task, as you.")
  .argument("<task>", "its number, T-12 (or 12)")
  .argument("<text...>", 'the comment, in Markdown ("-" reads stdin)')
  .action(
    action(async (ref: string, words: string[]) => {
      const found = await findTask(ref);
      const text = words.length === 1 && words[0] === "-" ? await readStdin() : words.join(" ");
      if (!text.trim()) throw new Error("The comment is empty.");
      await apiJson(`/tasks/${found.id}/comments`, { method: "POST", json: { body: text } });
      const ctx = await context();
      console.log(`${chalk.green("✓")} Commented on ${taskLine({ ...found, comments: found.comments + 1 }, ctx)}`);
    }),
  );

export const taskCommand = new Command("task")
  .alias("tasks")
  .description("Add, list, show and change tasks (the app's Tasks page).")
  .addCommand(add)
  .addCommand(list)
  .addCommand(show)
  .addCommand(done)
  .addCommand(edit)
  .addCommand(comment)
  .addHelpText(
    "after",
    `
Examples:
  rye task add "rotate the API key tomorrow 3pm #ops !high"
  rye task add "Quarterly access review" --due "dec 31" --label audit --assignee me
  rye task list --today
  rye task done T-12`,
  );
