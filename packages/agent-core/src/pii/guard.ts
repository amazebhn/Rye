/**
 * PII mode: the one choke point (docs/design/pii-mode.md §3).
 *
 * Every model call in Rye goes through the `models` collection of llm-provider.ts: the agent loop,
 * the Claude harness, subagents, titles and step labels, compaction, goal checks, SOP and skill
 * extraction, chat categorizing, the "chat" decision model. `guardModels` wraps that collection,
 * so none of those callers can forget: what they send is tokenized and what comes back is restored,
 * whenever the run or call they belong to is in PII mode (`ambientScope`).
 *
 * - Not in PII mode: the call goes straight through, untouched.
 * - In PII mode, a hosted model: `PiiScope.guard` on the way out, `wrapStream` on the way back.
 * - In PII mode, a local model (Ollama) with "mask local models" off: nothing leaves the machine,
 *   so the model gets real values (tokens from earlier hosted turns swapped back).
 *
 * `tests/pii-callers.test.ts` lists every call site and fails when a new one appears unlisted, and
 * every other place that sends text to a service (the Clef decision endpoint, Copilot embeddings, a
 * rerank server) is listed there too with how it is covered.
 */

import type { Api, AssistantMessage, AssistantMessageEventStream, Context, Model, MutableModels } from "@earendil-works/pi-ai";
import { ambientScope } from "./service.js";

/** What sits below the guard: the real collection, or a test's stand-in. */
export type ModelTransport = (model: Model<Api>, context: Context, options: unknown) => AssistantMessageEventStream;

let testTransport: ModelTransport | null = null;

/**
 * Tests only: replaces what is below the guard, so a test sees exactly what would have gone to a
 * provider and no provider (the Claude harness included) is ever started.
 */
export function setModelTransportForTests(transport: ModelTransport | null): void {
  testTransport = transport;
}

type StreamMethod = "stream" | "streamSimple";

export function guardModels(inner: MutableModels): MutableModels {
  const send = (method: StreamMethod, model: Model<Api>, context: Context, options: unknown): AssistantMessageEventStream =>
    testTransport ? testTransport(model, context, options) : (inner[method] as (m: Model<Api>, c: Context, o: unknown) => AssistantMessageEventStream).call(inner, model, context, options);

  const guardedStream = (method: StreamMethod, model: Model<Api>, context: Context, options: unknown): AssistantMessageEventStream => {
    const scope = ambientScope();
    if (!scope) return send(method, model, context, options);
    if (!scope.masks(model)) return send(method, model, scope.unmasked(context), options);
    return scope.wrapStream(send(method, model, scope.guard(context), options));
  };

  const guardedComplete = (method: StreamMethod, model: Model<Api>, context: Context, options: unknown): Promise<AssistantMessage> => {
    // Not in PII mode and no stand-in: the collection's own `complete`, exactly as before.
    if (!testTransport && !ambientScope()) {
      const complete = method === "stream" ? inner.complete : inner.completeSimple;
      return (complete as (m: Model<Api>, c: Context, o: unknown) => Promise<AssistantMessage>).call(inner, model, context, options);
    }
    return guardedStream(method, model, context, options).result();
  };

  return new Proxy(inner, {
    get(target, prop) {
      if (prop === "stream" || prop === "streamSimple") return (model: Model<Api>, context: Context, options: unknown) => guardedStream(prop, model, context, options);
      if (prop === "complete") return (model: Model<Api>, context: Context, options: unknown) => guardedComplete("stream", model, context, options);
      if (prop === "completeSimple") return (model: Model<Api>, context: Context, options: unknown) => guardedComplete("streamSimple", model, context, options);
      const value = Reflect.get(target, prop, target) as unknown;
      return typeof value === "function" ? (value as (...args: unknown[]) => unknown).bind(target) : value;
    },
  });
}
