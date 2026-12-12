/**
 * Agent collaboration & routing settings — persisted in DATA_DIR/agent-settings.json.
 */

import { existsSync, mkdirSync, readFileSync, writeFileSync } from "node:fs";
import { dirname, join } from "node:path";
import { z } from "zod";
import { DATA_DIR } from "../config.js";

export const AGENT_CHATTINESS_LEVELS = ["off", "low", "medium", "high"] as const;
export type AgentChattiness = (typeof AGENT_CHATTINESS_LEVELS)[number];

export const AgentCollaborationSettingsSchema = z.object({
  /** When true, use the decision model to route untagged messages in generic chats to a relevant agent. */
  autoRoute: z.boolean().default(false),
  /** When true, allow other relevant agents to reply after an agent responds in a generic chat. */
  allowAgentReplies: z.boolean().default(false),
  /** Controls max agent-to-agent hops and relevance sensitivity. */
  chattiness: z.enum(AGENT_CHATTINESS_LEVELS).default("low"),
  /**
   * Subagents: separate model calls the agent can hand a bounded job to, which return only their findings.
   * Off removes the tools (the agent can't delegate at all).
   */
  subagents: z.boolean().default(true),
  /**
   * Adds one line to the system prompt telling the agent to prefer subagents for work with independent
   * parts (`subagentReminder`). Without it they are still offered; the model just isn't nudged. On by
   * default because the base prompt always carried such a line before these settings existed. (The user
   * named it "prefer"; it was briefly "encourage".)
   */
  preferSubagents: z.boolean().default(true),
  /**
   * "Remember recent chats" for Rye itself (docs/design/journal.md): a line per chat Rye answered in, written in the
   * background, and a glimpse of them on the first message of a chat. On by default (the user, 2026-12-12); agents
   * have their own switch. **Stored only when turned off**, as `rememberChats: false` in the file (`fileJournal`): an
   * install with no file, or a file without it, is on. Not stored as `journal`, because for a day the default was
   * off and every save wrote `journal: false`, which would have kept those installs off.
   */
  journal: z.boolean().default(true),
});

export type AgentCollaborationSettings = z.infer<typeof AgentCollaborationSettingsSchema>;

export const DEFAULT_AGENT_SETTINGS: AgentCollaborationSettings = {
  autoRoute: false,
  allowAgentReplies: false,
  chattiness: "low",
  subagents: true,
  preferSubagents: true,
  journal: true,
};

/**
 * The one line about subagents in the system prompt: only while they are on and the user wants them
 * preferred. Everything else about a subagent (its instructions, its tools) lives in the subagent's own
 * prompt, so adding kinds of subagent adds nothing here.
 */
export function subagentReminder(settings: Pick<AgentCollaborationSettings, "subagents" | "preferSubagents">): string {
  if (!settings.subagents || !settings.preferSubagents) return "";
  return (
    "**Subagents:** when a task has several independent angles (e.g. logs AND service health AND the database), prefer spawn_subagents_tool: " +
    "it runs up to 3 investigations in parallel, and each returns only its findings, which keeps their raw output out of your context."
  );
}

const SETTINGS_FILE = join(DATA_DIR, "agent-settings.json");

export function chattinessPolicy(level: AgentChattiness): { maxHops: number; minConfidence: number; guidance: string } {
  switch (level) {
    case "high":
      return {
        maxHops: 4,
        minConfidence: 0.48,
        guidance: "Be collaborative: pick another specialist if they can add useful context, verify a detail, or build on the previous reply.",
      };
    case "medium":
      return {
        maxHops: 2,
        minConfidence: 0.62,
        guidance: "Pick another specialist only if they have meaningful complementary expertise or an important angle not yet covered.",
      };
    case "low":
      return {
        maxHops: 1,
        minConfidence: 0.78,
        guidance: "Be conservative: pick another specialist ONLY if there is a clear gap, risk, or domain-specific follow-up that strongly needs them.",
      };
    case "off":
    default:
      return { maxHops: 0, minConfidence: 1, guidance: "" };
  }
}

export function readAgentSettings(filePath = SETTINGS_FILE): AgentCollaborationSettings {
  try {
    if (!existsSync(filePath)) return { ...DEFAULT_AGENT_SETTINGS };
    const raw = JSON.parse(readFileSync(filePath, "utf8")) as unknown;
    const parsed = AgentCollaborationSettingsSchema.safeParse(raw);
    return parsed.success ? { ...parsed.data, journal: fileJournal(raw) } : { ...DEFAULT_AGENT_SETTINGS };
  } catch {
    return { ...DEFAULT_AGENT_SETTINGS };
  }
}

/** Rye's journal switch as stored: on unless the file says `rememberChats: false` (an old `journal` key is ignored). */
function fileJournal(raw: unknown): boolean {
  return !(raw && typeof raw === "object" && (raw as { rememberChats?: unknown }).rememberChats === false);
}

export function writeAgentSettings(
  patch: Partial<AgentCollaborationSettings>,
  filePath = SETTINGS_FILE,
): AgentCollaborationSettings {
  const current = readAgentSettings(filePath);
  const next = AgentCollaborationSettingsSchema.parse({ ...current, ...patch });
  mkdirSync(dirname(filePath), { recursive: true });
  // The journal's switch is written only when off, under its own key (see `journal` in the schema).
  const { journal, ...rest } = next;
  writeFileSync(filePath, JSON.stringify(journal ? rest : { ...rest, rememberChats: false }, null, 2), "utf8");
  return next;
}
