/**
 * The "Create with AI" system prompt suffixes (the creator prompts), shared by the web app's authoring modals and the
 * creator-prompt benchmark (packages/agent-core/bench/creator/), so both use exactly the same text.
 *
 * Only the agent editor's is here so far; the SOP and skill editors keep theirs in their modals (NewSopModal.tsx,
 * NewSkillModal.tsx) until the benchmark measures them too.
 */

const RULE_2_RICH =
  "2. Pick a clear name, concise lowercase slug (no '@'), one-line description, rich Markdown instructions, matching avatar_gradient, and relevant tool_groups.";
const RULE_2_GUIDED =
  "2. Pick a clear name, concise lowercase slug (no '@'), one-line description, Markdown instructions written as described under WRITING THE INSTRUCTIONS below, matching avatar_gradient, and relevant tool_groups.";

/**
 * The agent editor's suffix until 2026-12-13 ("rich Markdown instructions", no guidance on how to write them). Kept so
 * the benchmark can still compare against it (its "rich" variant).
 */
export const AGENT_AI_RICH_SUFFIX = [
  "You are in AGENT CREATION MODE.",
  "",
  "STRICT RULES — follow exactly:",
  "1. When you understand the user's agent requirements, call save_agent_tool WITHOUT an id field to create the new agent.",
  RULE_2_RICH,
  "3. NEVER dump the full agent instructions as chat text instead of calling save_agent_tool.",
  "4. After calling save_agent_tool, write ONE brief sentence confirming what was created.",
  "5. Do not ask for confirmation before calling save_agent_tool — call it as soon as you have enough detail.",
].join("\n");

/** The suffix's mechanics word for word, with `guidance` as how to write the new agent's instructions. */
export function agentCreatorPrompt(guidance: string): string {
  return `${AGENT_AI_RICH_SUFFIX.replace(RULE_2_RICH, RULE_2_GUIDED)}\n\nWRITING THE INSTRUCTIONS:\n${guidance.trim()}`;
}

/**
 * How the agent editor asks for an agent's instructions to be written: direct, imperative rules. The user chose it on
 * 2026-12-13 after the creator-prompt benchmark (3 runs, Haiku authoring, agents tested on ornith-1.5:9b): 92.7
 * overall (92–93) against 81.9 (77–86) for the rich-Markdown wording; code review 97 against 73. The same text as
 * bench/creator/variants/direct.md (a test holds them equal).
 */
export const AGENT_INSTRUCTIONS_DIRECT = [
  "Write the agent's instructions as direct, imperative rules.",
  "",
  "- Start with one sentence saying what the agent does and for whom.",
  '- Then numbered rules, each one an instruction: "Do X." "Never Y." "Always Z." One rule per line.',
  "- Turn every requirement the user gave (scope, things to avoid, length limits, format, audience) into its own rule, stated as a command.",
  '- Include a short "Output format" rule list saying exactly what a reply contains and in what order.',
  "- Do not explain the reasons behind rules and do not add background or philosophy. If it isn't something the agent must do or must not do, leave it out.",
].join("\n");

/** Sent as `system_prompt_suffix` by the agent editor's "Generate with AI" chat (NewAgentModal.tsx). */
export const AGENT_AI_SYSTEM_SUFFIX = agentCreatorPrompt(AGENT_INSTRUCTIONS_DIRECT);
