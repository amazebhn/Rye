import React from "react";
import { Sparkles } from "lucide-react";

/** What the server suggests from the models installed in Ollama (`suggestions` in GET /models/settings). */
export interface ModelSuggestions {
  decision?: { model: string; why: string };
  embedding?: { model: string; why: string };
  rerank?: { provider: "decision" | "ollama"; model?: string; decision_model?: string; why: string };
  unusable_rerankers: Array<{ model: string; problem: string }>;
}

/** A model id without its registry path or ":latest", as the rows name it. */
export const shortModelName = (name: string) => name.split("/").pop()!.replace(/:latest$/, "");

/**
 * A suggested model, as a row of the settings list it belongs to: what it is and why, and one button that applies it.
 * Offered only while that setting isn't set up; never applied by itself.
 */
export function SuggestionRow({ title, why, action, disabled, onUse }: {
  title: string;
  why: string;
  action: string;
  disabled?: boolean;
  onUse: () => void;
}) {
  return (
    <div className="settings-task settings-suggestion">
      <div className="settings-task-text">
        <span className="settings-task-name">
          <Sparkles size={13} aria-hidden="true" className="settings-suggestion-icon" /> {title}
        </span>
        <span className="settings-task-desc">{why}</span>
      </div>
      <button type="button" className="btn btn--primary btn--sm" disabled={disabled} onClick={onUse}>
        {action}
      </button>
    </div>
  );
}

/** Installed rerankers Ollama can't score (zerank, cross-encoders), each with why: a note, not something to pick. */
export function UnusableRerankers({ items }: { items: ModelSuggestions["unusable_rerankers"] }) {
  if (items.length === 0) return null;
  return (
    <div className="settings-task">
      <div className="settings-task-text">
        {items.map((r) => (
          <React.Fragment key={r.model}>
            <span className="settings-task-name" title={r.model}>{shortModelName(r.model)} is installed in Ollama</span>
            <span className="settings-task-desc">{r.problem}</span>
          </React.Fragment>
        ))}
      </div>
    </div>
  );
}
