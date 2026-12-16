/**
 * The note on a new chat's first turn after setup (docs/design/onboarding.md §5.9): "Start chatting" sends "Hi Rye!
 * What can you help me with?" with `intro: true`, and this note in that turn's `<rye_context>` (never the system
 * prompt) tells the model what is set up, so the reply is about this install. Built on the server from what it holds;
 * the page only asks for it. About 150–300 tokens, once.
 */

export interface IntroFacts {
  name: string;
  role: string;
  background: "" | "code" | "sql" | "none";
  /** "GitHub Copilot", "Claude", "ornith-1.5:9b on this computer" */
  answerer: string;
  searchByMeaning: boolean;
  fastRouting: boolean;
  databases: { name: string; engine: string; description: string }[];
  /** Kits' results: "T-1 Revenue by region, last week", "@checker", "Inbox/". */
  starters: { tasks: string[]; agents: string[]; notes: boolean };
  skipped: string[];
}

const clip = (s: string, n: number) => (s.length > n ? `${s.slice(0, n - 1)}…` : s);

export function setupNote(f: IntroFacts): string {
  const lines: string[] = ["**First chat after setup.** The user just finished setting Rye up. What is set up now:"];
  const who = [f.name && `name ${clip(f.name, 60)}`, f.role && `role: ${clip(f.role, 40)}`, f.background === "code" ? "writes code" : f.background === "sql" ? "knows some SQL" : f.background === "none" ? "isn't technical" : ""].filter(Boolean);
  if (who.length) lines.push(`- The user: ${who.join(", ")}.`);
  lines.push(`- Answering: ${f.answerer}.`);
  lines.push(`- Search by meaning: ${f.searchByMeaning ? "on" : "off (notes and past chats are found by keywords)"}. Fast routing: ${f.fastRouting ? "on" : "off"}.`);
  if (f.databases.length) {
    lines.push(`- Databases: ${f.databases.slice(0, 6).map((d) => `${d.name} (${d.engine}${d.description ? `: ${clip(d.description, 80)}` : ""})`).join("; ")}.`);
  } else {
    lines.push("- No database connected yet.");
  }
  const starters = [
    f.starters.tasks.length ? `tasks ${f.starters.tasks.slice(0, 3).join(", ")}` : "",
    f.starters.agents.length ? `agents ${f.starters.agents.join(", ")}` : "",
    f.starters.notes ? "a notes folder" : "",
  ].filter(Boolean);
  if (starters.length) lines.push(`- Starters added: ${starters.join("; ")}.`);
  if (f.skipped.length) lines.push(`- Skipped for now: ${f.skipped.join(", ")}.`);
  lines.push(
    `How to answer: this is the user's first message. Greet them${f.name ? " by name" : ""}, then say in 3–5 short bullets what you can do for them now with what is set up, each with one concrete example question they could ask${f.role ? ", chosen for their role" : ""}. Name anything worth setting up next in one sentence. Don't run tools for this answer.${f.background === "none" ? " Plain words, no setup jargon." : ""}`,
  );
  return lines.join("\n");
}

const STEP_NAMES: Record<string, string> = { provider: "Copilot or Claude", ollama: "Ollama", models: "local models", database: "a database", about: "about you", addons: "add-ons" };
export const skippedNames = (steps: string[]) => steps.map((s) => STEP_NAMES[s] ?? s);
