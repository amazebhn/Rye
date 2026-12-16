/**
 * The OPRO-style optimizer: shows a model the creator-prompt guidance tried so far with its scores (worst first, as
 * OPRO does, so the best sit nearest the instruction) and a few low-scoring results of the best one with why they
 * failed, and asks for a new guidance it expects to score higher. Only the WRITING THE INSTRUCTIONS section is
 * rewritten; the suffix's mechanics stay fixed (variants.ts `creatorPrompt`), so a bad proposal can't break saving.
 *
 * It sees failed rubric items and check names (that is the signal), but is told to keep the guidance general and
 * not to name the benchmark's tasks or products. The variants it writes are scored on the same tasks it saw, so its
 * scores are in-sample: the report says so. Pure parts are tested in tests/bench-creator.test.ts.
 */

export const OPTIMIZER_INSTRUCTIONS = [
  "You improve prompts. You write the guidance part of a \"creator prompt\": the instructions an AI assistant follows when a user asks it to create a custom AI agent.",
  "The assistant turns the user's short description into the new agent's name, description and instructions, and saves them. The created agent then works on realistic tasks for its role and is scored.",
  "You will be shown earlier versions of the guidance with their scores, and examples of where agents built with the best version did badly.",
  "Write a new version you expect to score higher than every earlier one. Think about what kind of instructions make an agent do its job well, and why the examples failed.",
  "The guidance must stay general: it is used for any kind of agent (engineering, design, writing, support, data). Never name the specific tasks, products or examples you were shown.",
  "Reply with the new guidance only, between <guidance> and </guidance>, and nothing else.",
].join("\n");

export interface HistoryEntry {
  name: string;
  /** null for the baseline, which has no guidance section. */
  guidance: string | null;
  /** 0–100, the mean over roles. */
  score: number;
  perRole: Record<string, number>;
}

export interface FailureExample {
  roleTitle: string;
  /** What the user asked the creator for. */
  brief: string;
  taskTitle: string;
  /** The created agent's instructions (excerpt). */
  instructions: string;
  /** The agent's reply to the task (excerpt). */
  reply: string;
  /** Items it failed, with what the check or judge said. */
  failed: Array<{ text: string; note: string }>;
  score: number;
}

const BASELINE_GUIDANCE = "(no guidance section: the base rules only ask for \"rich Markdown instructions\")";
const cut = (s: string, n: number) => (s.length > n ? `${s.slice(0, n)} […]` : s);

export function optimizerMessage(history: HistoryEntry[], examples: FailureExample[], maxWords = 250): string {
  const sorted = [...history].sort((a, b) => a.score - b.score);
  const lines: string[] = ["EARLIER VERSIONS OF THE GUIDANCE, WORST FIRST:", ""];
  for (const h of sorted) {
    const roles = Object.entries(h.perRole)
      .map(([r, s]) => `${r} ${s.toFixed(0)}`)
      .join(", ");
    lines.push(`Version "${h.name}" (score ${h.score.toFixed(1)} of 100; by role: ${roles}):`, "<guidance>", h.guidance ?? BASELINE_GUIDANCE, "</guidance>", "");
  }
  lines.push("WHERE AGENTS BUILT WITH THE BEST VERSION DID BADLY:", "");
  for (const [i, e] of examples.entries()) {
    lines.push(
      `Example ${i + 1}: a ${e.roleTitle.toLowerCase()} (task score ${(e.score * 100).toFixed(0)} of 100)`,
      `The user asked the assistant for: ${cut(e.brief, 300)}`,
      "The instructions the assistant wrote for the agent began:",
      cut(e.instructions, 700),
      `On the task "${e.taskTitle}" the agent replied (start):`,
      cut(e.reply, 500),
      "What went wrong:",
      ...e.failed.slice(0, 6).map((f) => `- ${f.text}${f.note ? ` (${cut(f.note, 160)})` : ""}`),
      "",
    );
  }
  lines.push(`Now write the new guidance, under ${maxWords} words, between <guidance> and </guidance>.`);
  return lines.join("\n");
}

/** The guidance from the optimizer's answer, or null when there is none worth trying. */
export function parseGuidance(answer: string): string | null {
  const text = answer.replace(/<think(ing)?>[\s\S]*?<\/think(ing)?>/gi, "");
  const tagged = [...text.matchAll(/<guidance>([\s\S]*?)<\/guidance>/gi)].map((m) => m[1].trim()).filter((g) => g.length >= 40);
  const guidance = tagged.at(-1) ?? null;
  if (!guidance) return null;
  if (guidance.length > 4000) return guidance.slice(0, 4000);
  return guidance;
}
