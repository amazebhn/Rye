import { Command } from "commander";
import chalk from "chalk";
import type { SetupCheck, SetupFix, SetupOverview } from "@rye/shared";
import { apiJson, webUrlOf } from "../agent.js";
import { action, EXIT, printJson, requireServer } from "../output.js";

/**
 * `rye doctor`: Settings → Setup in a terminal (docs/design/onboarding.md §4.4). Reads `GET /setup/` and prints every
 * check with what fixes it; changes nothing. Exit 1 when a check Rye can't answer without fails, 3 with no server.
 */

const MARKS: Record<SetupCheck["status"], string> = { ok: "✓", warn: "!", fail: "✗", off: "·" };
const COLOURS: Record<SetupCheck["status"], (s: string) => string> = { ok: chalk.green, warn: chalk.yellow, fail: chalk.red, off: chalk.dim };
const GROUP_TITLES: Record<SetupCheck["group"], string> = {
  providers: "Copilot and Claude",
  ollama: "Ollama",
  models: "Models",
  connections: "Connections",
  config: "Configuration",
};

/** What a fix is in a terminal: a command to run, a page to open, or where the button is. */
export function fixLine(fix: SetupFix, webUrl = "http://localhost:8080"): string {
  switch (fix.kind) {
    case "command":
      return `Run: ${fix.command}`;
    case "link":
      return `${fix.label}: ${fix.external ? fix.href : `${webUrl}${fix.href}`}`;
    case "pull":
      return `Download it: ollama pull ${fix.model} (or ${fix.label} in Settings → Setup)`;
    case "action":
      return `${fix.label} in Settings → Setup`;
  }
}

/** The report's lines, grouped as the Setup page groups them. Plain text; the caller colours the marks. */
export function doctorLines(o: SetupOverview, webUrl?: string): { status: SetupCheck["status"] | null; text: string }[] {
  const out: { status: SetupCheck["status"] | null; text: string }[] = [];
  for (const group of Object.keys(GROUP_TITLES) as SetupCheck["group"][]) {
    const checks = o.checks.filter((c) => c.group === group);
    if (checks.length === 0) continue;
    out.push({ status: null, text: GROUP_TITLES[group] });
    for (const c of checks) {
      out.push({ status: c.status, text: `${c.title}: ${c.reason}` });
      if (c.status !== "ok" && c.fix) out.push({ status: null, text: `    ${fixLine(c.fix, webUrl)}` });
      if (c.status !== "ok" && c.also) out.push({ status: null, text: `    ${fixLine(c.also, webUrl)}` });
    }
  }
  return out;
}

/** Exit 1 when Rye can't answer: a required check failing, or nothing able to chat. */
export function doctorExit(o: SetupOverview): number {
  return o.checks.some((c) => c.required && c.status === "fail") || !o.can_chat ? EXIT.error : EXIT.ok;
}

export const doctorCommand = new Command("doctor")
  .description("Check what Rye needs (providers, Ollama, models, databases) and say what fixes each; changes nothing")
  .option("--json", "print the checks as JSON")
  .action(
    action(async (opts: { json?: boolean }) => {
      const health = await requireServer();
      const overview = await apiJson<SetupOverview>("/setup/");
      if (opts.json) {
        printJson(overview);
        process.exit(doctorExit(overview));
      }
      console.log();
      for (const line of doctorLines(overview, webUrlOf(health))) {
        if (line.status === null) console.log(line.text.startsWith("    ") ? chalk.dim(line.text) : chalk.bold(line.text));
        else console.log(`  ${COLOURS[line.status](MARKS[line.status])} ${line.text}`);
      }
      console.log();
      const code = doctorExit(overview);
      console.log(code === EXIT.ok ? chalk.green("Rye can answer.") : chalk.red("Rye can't answer yet: fix what's marked ✗ above."));
      process.exit(code);
    }),
  );
