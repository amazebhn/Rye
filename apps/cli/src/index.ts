#!/usr/bin/env bun
/**
 * Rye's command line: chat with the agent, and use tasks, notes, chats and SOPs, against a running Rye server
 * (packages/agent-core). It reimplements nothing: every command calls the server's routes (docs/design/cli.md).
 */

import { program } from "commander";
import { chatCommand } from "./commands/chat.js";
import { chatsCommand } from "./commands/chats.js";
import { taskCommand } from "./commands/task.js";
import { noteCommand } from "./commands/note.js";
import { sopCommand } from "./commands/sop.js";
import { configCommand } from "./commands/config.js";
import { doctorCommand } from "./commands/doctor.js";
import { setUrlFlag } from "./config.js";

program
  .name("rye")
  .description("Rye: an agent for production support and investigations. Talks to a running Rye server.")
  .version("0.3.0")
  .option("--url <address>", "the Rye server to talk to (else RYE_AGENT_URL, `rye config set agentUrl`, config.toml, http://127.0.0.1:7337)")
  .hook("preAction", () => setUrlFlag(program.opts<{ url?: string }>().url))
  .addHelpText("after", "\nExit codes: 0 done, 1 error, 2 a chat is waiting on you, 3 no server.");

program.addCommand(chatCommand);
program.addCommand(taskCommand);
program.addCommand(noteCommand);
program.addCommand(chatsCommand);
program.addCommand(sopCommand);
program.addCommand(configCommand);
program.addCommand(doctorCommand);

await program.parseAsync();
