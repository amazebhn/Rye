import { describe, expect, test } from "bun:test";
import type { AgentDefinition } from "../src/agents/store.js";
import { isContinuationMessage, pickAutoRoutedAgent, previousWorker, type DecideFn } from "../src/agents/router.js";

const agent = (id: string, slug: string, name: string): AgentDefinition =>
  ({
    id,
    slug,
    name,
    description: `${name} things`,
    instructions: "help",
    avatar: { kind: "gradient", value: "sunset" },
    model: null,
    env: null,
    tool_groups: [],
    skip_base_prompt: false,
    chat_id: null,
  }) as unknown as AgentDefinition;

const db = agent("agt_db", "db", "DB");
const aws = agent("agt_aws", "aws", "AWS");
const agents = [db, aws];
const get = (id: string) => agents.find((a) => a.id === id) ?? null;

const answer = (choice: string, confidence: number): DecideFn => async () => ({
  responder: { type: "choice", choice, confidence, probabilities: { [choice]: confidence } },
});
const never: DecideFn = async () => {
  throw new Error("the decision model must not be asked");
};

describe("previousWorker: who was doing the work", () => {
  const user = { role: "user", content: "hi" };

  test("nobody when the chat is empty or Rye answered", () => {
    expect(previousWorker([], false, get)).toBeNull();
    expect(previousWorker([user, { role: "assistant", content: "hello" }], false, get)).toBeNull();
  });

  test("the agent that answered last", () => {
    const w = previousWorker([user, { role: "assistant", content: "…", agentId: db.id, meta: { routed: "auto" } }], false, get);
    expect(w).toEqual({ agent: db, waiting: false });
  });

  test("a reply an agent merely added doesn't take the work; a hand-off does", () => {
    const first = { role: "assistant", content: "on it", agentId: db.id, meta: { routed: "auto" } };
    expect(previousWorker([user, first, { role: "assistant", content: "+1", agentId: aws.id, meta: { routed: "follow-up" } }], false, get)?.agent).toBe(db);
    expect(previousWorker([user, first, { role: "assistant", content: "mine now", agentId: aws.id, meta: { routed: "handoff" } }], false, get)?.agent).toBe(aws);
    // Rye answered and an agent chimed in: the work is still Rye's.
    expect(previousWorker([user, { role: "assistant", content: "sure" }, { role: "assistant", content: "+1", agentId: aws.id, meta: { routed: "follow-up" } }], false, get)).toBeNull();
  });

  test("only replies to the last user message count", () => {
    const old = { role: "assistant", content: "earlier", agentId: db.id };
    expect(previousWorker([user, old, user, { role: "assistant", content: "rye here" }], false, get)).toBeNull();
  });

  test("waiting: paused at the tool-round limit, or a question or approval is open", () => {
    const reply = { role: "assistant", content: "…", agentId: db.id };
    expect(previousWorker([user, { ...reply, paused: true }], false, get)?.waiting).toBe(true);
    expect(previousWorker([user, reply], true, get)?.waiting).toBe(true);
    expect(previousWorker([user, reply], false, get)?.waiting).toBe(false);
  });

  test("an agent that no longer exists is nobody", () => {
    expect(previousWorker([user, { role: "assistant", content: "…", agentId: "agt_gone" }], false, get)).toBeNull();
  });
});

describe("isContinuationMessage", () => {
  test("short answers to the previous reply", () => {
    for (const m of ["yes", "Yes please", "ok go ahead", "do it", "continue", "sounds good, thanks", "2", "the second one", "no", "what's next?"]) {
      expect(isContinuationMessage(m)).toBe(true);
    }
  });
  test("not a new request, however short, and not a long message that starts with yes", () => {
    for (const m of ["why is replication lagging?", "check the ECS cluster", "", "yes and also can you look at the billing tables in the other database for me"]) {
      expect(isContinuationMessage(m)).toBe(false);
    }
  });
});

describe("pickAutoRoutedAgent with an agent already working", () => {
  const base = { recentTurns: [], agents };

  test("a continuation stays without asking the model", async () => {
    expect(await pickAutoRoutedAgent({ ...base, message: "yes go ahead", current: db, decideFn: never })).toBe(db);
  });

  test("the model is told who is working, and choosing it again needs no confidence", async () => {
    let seen: { state: any; instructions: string; criteria: Record<string, string> } | null = null;
    const decideFn: DecideFn = async (state, questions) => {
      const q = questions.responder as { instructions: string; criteria: Record<string, string> };
      seen = { state, instructions: q.instructions, criteria: q.criteria };
      return { responder: { type: "choice", choice: "db", confidence: 0.3, probabilities: { db: 0.3 } } };
    };
    expect(await pickAutoRoutedAgent({ ...base, message: "and what about the replica?", current: db, decideFn })).toBe(db);
    expect(seen!.state.currently_working_with_user).toBe("db");
    expect(seen!.instructions).toContain("'db' answered last");
    expect(seen!.criteria.db).toContain("ALREADY WORKING WITH THE USER");
    expect(seen!.criteria.aws).not.toContain("ALREADY WORKING");
  });

  test("leaving it takes a confident choice", async () => {
    const message = "now look at the ECS service";
    expect(await pickAutoRoutedAgent({ ...base, message, current: db, decideFn: answer("aws", 0.7) })).toBe(db);
    expect(await pickAutoRoutedAgent({ ...base, message, current: db, decideFn: answer("aws", 0.9) })).toBe(aws);
    expect(await pickAutoRoutedAgent({ ...base, message, current: db, decideFn: answer("rye", 0.6) })).toBe(db);
    expect(await pickAutoRoutedAgent({ ...base, message, current: db, decideFn: answer("rye", 0.95) })).toBeNull();
  });

  test("it stays when the model can't be asked", async () => {
    const failing: DecideFn = async () => {
      throw new Error("offline");
    };
    expect(await pickAutoRoutedAgent({ ...base, message: "and the indexes?", current: db, decideFn: failing })).toBe(db);
    expect(await pickAutoRoutedAgent({ ...base, message: "and the indexes?", decideFn: failing })).toBeNull();
  });

  test("asking for Rye by name drops the preference", async () => {
    // Routed as if nobody was working: 'rye' at any confidence is Rye, and a continuation word doesn't pin it.
    expect(await pickAutoRoutedAgent({ ...base, message: "ok rye, summarise that", current: db, decideFn: answer("rye", 0.5) })).toBeNull();
  });

  test("without an agent working, routing is as before", async () => {
    expect(await pickAutoRoutedAgent({ ...base, message: "mysql lag?", decideFn: answer("db", 0.9) })).toBe(db);
    expect(await pickAutoRoutedAgent({ ...base, message: "hello", decideFn: answer("db", 0.4) })).toBeNull();
  });

  test("an agent that was deleted since is not kept", async () => {
    const gone = agent("agt_gone", "gone", "Gone");
    expect(await pickAutoRoutedAgent({ ...base, message: "yes", current: gone, decideFn: answer("rye", 0.9) })).toBeNull();
  });
});
