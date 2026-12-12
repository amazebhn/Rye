import { Command } from "commander";
import chalk from "chalk";
import { apiJson, checkAgentHealth } from "../agent.js";
import { agentUrlWithSource, getConfig, RYE_CONFIG_FILE } from "../config.js";

/**
 * The CLI has one setting of its own, the server's address. Everything else (models, providers, environments,
 * databases) is the server's: config.toml, environment variables and the web app's Settings. `show` reads those from
 * the running server.
 */

export const configCommand = new Command("config").description(
  "Show which Rye server the CLI talks to and how that server is set up; set the CLI's one setting, the server address.",
);

configCommand
  .command("show")
  .description("Show the server address the CLI uses and the server's model, provider and environment")
  .action(async () => {
    const { url, source } = agentUrlWithSource();
    console.log(chalk.bold("\nCLI"));
    console.log(`  server:        ${chalk.cyan(url)} ${chalk.dim(`(from ${source})`)}`);
    console.log(`  CLI settings:  ${chalk.dim(getConfig().path)}`);

    const health = await checkAgentHealth();
    console.log(chalk.bold("\nServer"));
    if (!health) {
      console.log(chalk.red(`  Not reachable at ${url}.`));
      console.log(chalk.dim(`  Its configuration lives in ${RYE_CONFIG_FILE} (set RYE_CONFIG_DIR to use another folder).\n`));
      return;
    }
    console.log(`  harness:       ${chalk.cyan(health.harness ?? "pi")}`);
    console.log(`  provider:      ${chalk.cyan((health.providers ?? [health.provider]).filter(Boolean).join(", "))}`);
    console.log(`  default model: ${chalk.cyan(health.model ?? "?")}`);
    try {
      const envs = await apiJson<Array<{ key: string; name: string; isActive: boolean }>>("/env/");
      const active = envs.find((e) => e.isActive);
      const others = envs.filter((e) => !e.isActive).map((e) => e.key);
      console.log(`  environment:   ${chalk.cyan(active ? `${active.name} (${active.key})` : "default")}${others.length ? chalk.dim(`  others: ${others.join(", ")}`) : ""}`);
    } catch {
      // An older server without /env/: nothing more to say.
    }
    if (health.config_file) console.log(`  config file:   ${chalk.dim(health.config_file)}`);
    console.log(chalk.dim("\n  Models, providers and environments are set in that file or in the web app's Settings.\n"));
  });

configCommand
  .command("set <key> <value>")
  .description("Set the CLI's server address: rye config set agentUrl http://127.0.0.1:7337")
  .action((key: string, value: string) => {
    if (key === "llmProvider") {
      console.error(chalk.red("llmProvider is the server's setting, not the CLI's."));
      console.error(chalk.dim("Set llm_provider in the server's config.toml (rye config show says where), or pick models in the web app (Settings → Models)."));
      process.exit(1);
    }
    if (key !== "agentUrl") {
      console.error(chalk.red(`Unknown setting: ${key}. The CLI has one: agentUrl.`));
      process.exit(1);
    }
    try {
      const url = new URL(value);
      if (url.protocol !== "http:" && url.protocol !== "https:") throw new Error("not http");
    } catch {
      console.error(chalk.red(`Not an http(s) address: ${value}`));
      process.exit(1);
    }
    getConfig().set("agentUrl", value.replace(/\/+$/, ""));
    console.log(chalk.green(`✓ The CLI will talk to ${value}`) + chalk.dim(" (RYE_AGENT_URL and --url still take precedence)"));
  });

configCommand
  .command("reset")
  .description("Forget the CLI's saved server address (the server's own configuration is not touched)")
  .action(() => {
    getConfig().clear();
    console.log(chalk.green("✓ Cleared the CLI's saved settings.") + chalk.dim(` The server address is now ${agentUrlWithSource().url}.`));
  });
