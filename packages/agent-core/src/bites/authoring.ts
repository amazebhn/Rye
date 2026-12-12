/**
 * The bite authoring chat (docs/design/bites.md §8.1, §10.1.8): Settings → Bites' "Describe it" and "Edit with AI",
 * the same AI create/edit chats as agents, SOPs and skills (`AiCreateChat`, `AiEditorSheet`), which send
 * `system_prompt_suffix` and run on the `extraction` task model ("SOP & Skill capture").
 *
 * **It is narrow.** Unlike those chats it isn't Rye's general loop with its core tools: `POST /chat/` runs it as a
 * low-context run (`skip_base_prompt`) with exactly the hidden `bite_authoring` group (tools/bites.ts): read and save
 * a bite, and search the catalog's table and column names. No SQL tool, no memory, no Rye base prompt. It never runs
 * a lookup or a sampling query (the user: "no sample queries").
 *
 * The web app names the mode in the suffix's first line ("You are in BITE CREATION MODE." / "… EDITING MODE." with
 * "Bite id: <n>"); `authoringAgentFor` recognises it and returns the run's persona, a synthetic agent that is never
 * stored or shown as an agent (server.ts passes it to `runAgent` only, without the `agent` event).
 */

import type { AgentDefinition } from "../agents/store.js";
import { BITE_AUTHORING_GROUP } from "../tools/groups.js";
import { BITE_AUTHOR_ID } from "../tools/bites.js";

export { BITE_AUTHOR_ID };

const MODE_LINE = /^\s*You are in BITE (CREATION|EDITING) MODE\./;

export const BITE_AUTHOR_INSTRUCTIONS = [
  "You help the user define a bite in Rye. A bite is a kind of identifier (an order number, a customer ref, an account id) that Rye underlines wherever it appears in a chat; hovering one shows what it is and the answer of a read-only lookup query.",
  "",
  "A bite has: a name; a one-line description; a recognizer (how a value is spotted); the columns that hold such values; and up to 5 lookups (one SELECT each, with :value where the value goes, and the columns its card shows).",
  "",
  "Recognizers, best first:",
  "- shape: prefixes (e.g. ['ORD-']) then parts, each {chars: digit|upper|lower|alpha|alnum|hex, min, max} or {literal: '-'}; optionally check: luhn|mod97 and ignoreCase. A shape too generic to be an identifier (a bare short number, letters only) is refused: add a prefix or a check.",
  "- builtin: type email, uuid, ip, card, iban or phone. An IP bite has no lookups (its card links to an IP lookup site).",
  "- regex: one whole value, only when a shape can't say it.",
  "",
  "Rules:",
  "1. Work from what the user tells you and their example values. Ask one short question when something essential is missing (what it looks like, or which table holds it); otherwise save.",
  "2. To find where values live, use bite_catalog_tool (table and column names only). You cannot run queries or look at data, and must not ask to: the user tries lookups in the editor.",
  "3. Save with save_bite_tool, passing the user's examples as samples. If the result marks a sample ✗ or reports an error, fix it and save again with the bite's id; never create a second bite for the same thing.",
  "4. Write a lookup's SQL only from columns you found or the user named. Keep it to one SELECT … WHERE <column> = :value.",
  "5. After saving, say in one or two sentences what the bite recognises and what its card will show. Never paste the definition as chat text.",
].join("\n");

/** The run's persona for a bite authoring chat's suffix, or null when the suffix isn't one. */
export function authoringAgentFor(suffix: string | undefined | null): AgentDefinition | null {
  if (!suffix || !MODE_LINE.test(suffix)) return null;
  const at = new Date(0).toISOString();
  return {
    id: BITE_AUTHOR_ID,
    slug: "bite-author",
    name: "Rye",
    description: "",
    instructions: BITE_AUTHOR_INSTRUCTIONS,
    avatar: { kind: "gradient", value: "ocean" },
    model: null,
    env: null,
    tool_groups: [BITE_AUTHORING_GROUP],
    skip_base_prompt: true,
    chat_id: null,
    created_at: at,
    updated_at: at,
  };
}
