/**
 * The `models` collection's part in Ollama residency (ollama/residency.ts), for calls to Ollama models only:
 *
 * - every call is counted in flight while it runs, so its model is never unloaded under it;
 * - a chat model's call first gives the residency manager its chance to unload idle helpers (`prepareForChatCall`,
 *   from pi-ai's `onPayload`, which runs just before the request is sent; at most 1.5 s, never an error);
 * - a helper's call (titles and step labels, the journal, compaction or a goal check on another tier) has the helper
 *   keep-alive set once it ends (`OllamaResidency.touch`), since Ollama's OpenAI endpoint takes no keep_alive.
 *
 * The last two only in the server (`enableOllamaResidency`); elsewhere a call goes through exactly as before.
 */

import type { Api, AssistantMessage, AssistantMessageEventStream, Context, Model, MutableModels } from "@earendil-works/pi-ai";
import { getSettings, type Settings } from "../config.js";
import { beginOllamaCall, isChatModel, modelKey, ollamaResidency, prepareForChatCall, type CallRole } from "./residency.js";

type Method = "stream" | "streamSimple" | "complete" | "completeSimple";
type Options = { onPayload?: (payload: unknown, model: Model<Api>) => unknown } & Record<string, unknown>;

/** A chat model's role, or the helper role of the titles-and-labels model, or any other helper's. */
export function callRole(settings: Settings, id: string): CallRole {
  if (isChatModel(settings, id)) return "chat";
  const tier = settings.models?.tasks?.labels;
  const labels = tier ? (settings.models?.[tier] ?? "").trim() : "";
  return labels && modelKey(labels) === modelKey(id) ? "labels" : "task";
}

export function withOllamaResidency(inner: MutableModels, loadSettings: () => Settings = getSettings): MutableModels {
  const call = (method: Method, model: Model<Api>, context: Context, options: Options | undefined) => {
    const original = inner[method] as (m: Model<Api>, c: Context, o: unknown) => unknown;
    if (model.provider !== "ollama") return original.call(inner, model, context, options);
    const role = callRole(loadSettings(), model.id);
    let sent: Options | undefined = options;
    if (role === "chat" && ollamaResidency()) {
      const prior = options?.onPayload;
      sent = {
        ...options,
        onPayload: async (payload: unknown, m: Model<Api>) => {
          await prepareForChatCall(model.id);
          return prior ? prior(payload, m) : undefined;
        },
      };
    }
    const end = beginOllamaCall(model.id, role);
    const finish = () => {
      end();
      if (role !== "chat") void ollamaResidency()?.touch(model.id);
    };
    let out: unknown;
    try {
      out = original.call(inner, model, context, sent);
    } catch (err) {
      end();
      throw err;
    }
    if (method === "complete" || method === "completeSimple") {
      (out as Promise<AssistantMessage>).then(finish, finish);
    } else {
      (out as AssistantMessageEventStream).result().then(finish, finish);
    }
    return out;
  };

  return new Proxy(inner, {
    get(target, prop) {
      if (prop === "stream" || prop === "streamSimple" || prop === "complete" || prop === "completeSimple") {
        return (model: Model<Api>, context: Context, options?: Options) => call(prop, model, context, options);
      }
      const value = Reflect.get(target, prop, target) as unknown;
      return typeof value === "function" ? (value as (...args: unknown[]) => unknown).bind(target) : value;
    },
  });
}
