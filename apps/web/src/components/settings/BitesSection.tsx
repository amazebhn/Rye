import React, { useEffect, useMemo, useState } from "react";
import { Check, Pencil, Plus, ScanText, Search, Sparkles, Trash2, X } from "lucide-react";
import {
  BITE_BUILTIN_LABELS,
  BITE_BUILTIN_TYPES,
  BITE_CHECK_LABELS,
  BITE_LIMITS,
  IP_LOOKUP_SITE,
  SHAPE_CHARS,
  SHAPE_CHAR_LABELS,
  inferShape,
  ordinaryMatches,
  recognizerProblem,
  recognizes,
  shapeLabel,
  type BiteBuiltinType,
  type BiteCatalogResponse,
  type BiteCheck,
  type BiteColumn,
  type BiteDraft,
  type BiteLookupResult,
  type BiteRecognizer,
  type BitesConnection,
  type BiteView,
  type ShapeChars,
  type ShapePart,
} from "@rye/shared";
import Modal, { ModalCancelButton } from "../shared/Modal";
import RowMenu from "../shared/RowMenu";
import SelectMenu from "../shared/SelectMenu";
import ListPageHeader, { type ListView } from "../shared/ListPageHeader";
import CreateResourceModal from "../authoring/CreateResourceModal";
import AiEditorSheet from "../authoring/AiEditorSheet";
import type { EditSuggestion } from "../authoring/AiEmptyState";
import {
  createBite,
  deleteBite,
  onBiteIntent,
  refreshBites,
  reloadBites,
  searchBiteCatalog,
  takeBiteIntent,
  tryBiteLookup,
  updateBite,
  useBites,
  bitesEnv,
  type BiteIntent,
} from "../../utils/bitesApi";
import { biteSummaryLine, formatCell } from "../../utils/biteView";
import { openAppPath } from "../../utils/routes";
import "../../styles/bites.css";

/*
 * Settings → Bites (docs/design/bites.md §7.4, §8.1): the identifiers Rye underlines in the chat, each with what it
 * looks like, where its values live and how to look one up. A list page like MCP servers; a row opens the editor.
 *
 * The editor checks the recognizer as it is typed, in the browser, with the same shared functions the server uses
 * (`recognizes`, `ordinaryMatches`, `recognizerProblem`), so nothing is sent until Save or Try. "Where it lives" can
 * pick columns from the knowledge map's catalog (names and types only; typed fields when there is none).
 *
 * New bite is the authoring modal SOPs, skills and agents use (`CreateResourceModal`): the form, or "Generate with AI"
 * (`AiCreateChat`); an existing bite has "Edit with AI" (`AiEditorSheet`). Both chats run on the server as the bite
 * author (agent-core bites/authoring.ts): only the bite tools, no SQL, never a query.
 */

// ── The editor's draft ───────────────────────────────────────────────────────

type Kind = "shape" | "builtin" | "regex";

interface LookupDraft {
  connection: string;
  database: string;
  sql: string;
  fields: Array<{ column: string; label: string }>;
  timeoutSeconds: string;
  tryValue: string;
}

interface Draft {
  name: string;
  description: string;
  kind: Kind;
  prefixes: string;
  parts: ShapePart[];
  check: BiteCheck | "";
  ignoreCase: boolean;
  builtin: BiteBuiltinType;
  pattern: string;
  samples: string;
  columns: BiteColumn[];
  lookups: LookupDraft[];
}

const DEFAULT_PARTS: ShapePart[] = [{ chars: "digit", min: 6, max: 6 }];

function draftFrom(bite: BiteView | null, value?: string): Draft {
  const inferred = !bite && value ? inferShape([value])?.recognizer : undefined;
  const r: BiteRecognizer = bite?.recognizer ?? inferred ?? { kind: "shape", prefixes: [], parts: DEFAULT_PARTS };
  return {
    name: bite?.name ?? "",
    description: bite?.description ?? "",
    kind: r.kind,
    prefixes: r.kind === "shape" ? r.prefixes.join(", ") : "",
    parts: r.kind === "shape" ? r.parts : DEFAULT_PARTS,
    check: r.kind !== "builtin" ? (r.check ?? "") : "",
    ignoreCase: r.kind !== "builtin" ? Boolean(r.ignoreCase) : false,
    builtin: r.kind === "builtin" ? r.type : "uuid",
    pattern: r.kind === "regex" ? r.pattern : "",
    samples: value ?? "",
    columns: bite?.columns ?? [],
    lookups: (bite?.lookups ?? []).map((l) => ({
      connection: l.connection,
      database: l.database,
      sql: l.sql,
      fields: l.fields,
      timeoutSeconds: String(l.timeoutMs / 1000),
      tryValue: value ?? "",
    })),
  };
}

function recognizerOf(d: Draft): BiteRecognizer {
  const extra = { ...(d.ignoreCase ? { ignoreCase: true } : {}), ...(d.check ? { check: d.check } : {}) };
  if (d.kind === "builtin") return { kind: "builtin", type: d.builtin };
  if (d.kind === "regex") return { kind: "regex", pattern: d.pattern, ...extra };
  const prefixes = d.prefixes.split(/[,\s]+/).map((p) => p.trim()).filter(Boolean);
  return { kind: "shape", prefixes, parts: d.parts, ...extra };
}

function bodyOf(d: Draft): BiteDraft {
  return {
    name: d.name.trim(),
    description: d.description.trim(),
    recognizer: recognizerOf(d),
    enabled: true,
    surfaces: ["replies", "messages", "tables"],
    columns: d.columns.filter((c) => c.connection && c.table && c.column),
    lookups: d.lookups.map((l) => ({
      connection: l.connection,
      database: l.database.trim(),
      sql: l.sql.trim(),
      fields: l.fields.filter((f) => f.column.trim()).map((f) => ({ column: f.column.trim(), label: f.label.trim() || f.column.trim() })),
      timeoutMs: Math.round(Number(l.timeoutSeconds || 5) * 1000),
    })),
  };
}

const newLookup = (connection: string, value: string): LookupDraft => ({
  connection,
  database: "",
  sql: "SELECT *\nFROM orders\nWHERE order_no = :value",
  fields: [],
  timeoutSeconds: "5",
  tryValue: value,
});

/** A bite's draft with everything the form derives from it. */
function useBiteDraft(bite: BiteView | null, value?: string) {
  const [draft, setDraft] = useState<Draft>(() => draftFrom(bite, value));
  const [initial] = useState(() => JSON.stringify(draftFrom(bite, value)));
  const set = <K extends keyof Draft>(key: K, v: Draft[K]) => setDraft((d) => ({ ...d, [key]: v }));
  const recognizer = recognizerOf(draft);
  const problem = recognizerProblem(recognizer);
  return {
    draft,
    set,
    recognizer,
    problem,
    dirty: JSON.stringify(draft) !== initial,
    /** Something typed in a new bite: closing then asks first. */
    started: draft.name.trim() !== "" || draft.description.trim() !== "" || draft.columns.length > 0 || draft.lookups.length > 0,
    canSave: draft.name.trim() !== "" && problem === null,
  };
}
type BiteDraftState = ReturnType<typeof useBiteDraft>;

// ── The page ─────────────────────────────────────────────────────────────────

export default function BitesSection() {
  const { list, loaded } = useBites();
  const [query, setQuery] = useState("");
  const [view, setView] = useState<ListView>("list");
  const [editor, setEditor] = useState<BiteView | null>(null);
  const [creating, setCreating] = useState<{ value?: string } | null>(null);
  const [aiFor, setAiFor] = useState<number | null>(null);
  const [removing, setRemoving] = useState<BiteView | null>(null);
  const [error, setError] = useState<string | null>(null);
  const bites = list?.bites ?? [];
  const aiBite = aiFor === null ? null : (bites.find((b) => b.id === aiFor) ?? null);

  // "Make this a bite" (a reply's selection bar) and "Edit this bite" (a card's menu) open the editor here. An edit
  // waits for the list, which may not have arrived when the page opens.
  // Taken in an effect, not a state initializer: React may run an initializer twice, and taking is a side effect.
  const [intent, setIntent] = useState<BiteIntent | null>(null);
  // Read afresh on opening: a bite saved from a chat a moment ago names its chat once that chat is stored.
  useEffect(() => {
    void refreshBites();
  }, []);
  useEffect(() => {
    const take = () => {
      const i = takeBiteIntent();
      if (i) setIntent(i);
    };
    take();
    return onBiteIntent(take);
  }, []);
  useEffect(() => {
    if (!intent) return;
    if (intent.kind === "new") {
      setCreating({ value: intent.value });
      setIntent(null);
      return;
    }
    if (!list) return;
    const bite = list.bites.find((b) => b.id === intent.id);
    if (bite) setEditor(bite);
    setIntent(null);
  }, [intent, list]);

  const shown = useMemo(() => {
    const q = query.trim().toLowerCase();
    if (!q) return bites;
    return bites.filter((b) => [b.name, b.description, shapeLabel(b.recognizer), ...b.columns.map((c) => `${c.table}.${c.column}`)].join(" ").toLowerCase().includes(q));
  }, [bites, query]);

  const setEnabled = (bite: BiteView, enabled: boolean) => {
    setError(null);
    void updateBite(bite.id, { enabled }).catch((err: Error) => setError(err.message));
  };
  const openAi = (bite: BiteView) => {
    setEditor(null);
    setAiFor(bite.id);
  };

  return (
    <section className="settings-section" aria-labelledby="settings-bites-title">
      <ListPageHeader
        id="settings-bites-title"
        title="Bites"
        description="Identifiers Rye underlines in the chat, with what they are and a quick lookup."
        query={query}
        onQueryChange={setQuery}
        searchPlaceholder="Search bites…"
        searchLabel="Search bites"
        view={view}
        onViewChange={setView}
        primary={{ label: "New bite", icon: Plus, onClick: () => setCreating({}) }}
      />

      {error && <div className="settings-error" role="alert">{error}</div>}

      {!loaded ? (
        <p className="settings-placeholder">Loading bites…</p>
      ) : bites.length === 0 ? (
        <p className="settings-placeholder">
          No bites yet. Make one here, or select an identifier in a reply (an order number, an account id) and choose
          “Make this a bite”.
        </p>
      ) : shown.length === 0 ? (
        <p className="settings-placeholder">No bite matches "{query.trim()}".</p>
      ) : view === "card" ? (
        <ul className="sop-card-grid" aria-label="Bites">
          {shown.map((bite) => (
            <li key={bite.id} className={`sop-card bites-card${bite.enabled ? "" : " is-off"}`} onClick={() => setEditor(bite)}>
              <div className="sop-card-header">
                <button type="button" className="sop-card-title bites-open" onClick={(e) => { e.stopPropagation(); setEditor(bite); }} aria-haspopup="dialog">
                  <ScanText size={14} aria-hidden="true" />
                  <span className="bites-name">{bite.name}</span>
                </button>
                <BiteMenu onEdit={() => setEditor(bite)} onAi={() => openAi(bite)} onRemove={() => setRemoving(bite)} />
              </div>
              <p className="sop-card-preview bites-shape">{biteSummaryLine(bite)}</p>
              <div className="sop-card-footer">
                <span>{summary(bite)}</span>
                <BiteSwitch bite={bite} onChange={(on) => setEnabled(bite, on)} />
              </div>
            </li>
          ))}
        </ul>
      ) : (
        <ul className="settings-task-list bites-list" aria-label="Bites">
          {shown.map((bite) => (
            <li key={bite.id} className={bite.enabled ? "" : "is-off"}>
              <div className="settings-task">
                <button type="button" className="bites-row-open" onClick={() => setEditor(bite)} aria-haspopup="dialog" title="Edit">
                  <span className="settings-task-text">
                    <span className="settings-task-name">{bite.name}</span>
                    <span className="settings-task-desc bites-row-desc">
                      {biteSummaryLine(bite)} · {summary(bite)}
                    </span>
                  </span>
                </button>
                <BiteSwitch bite={bite} onChange={(on) => setEnabled(bite, on)} />
                <BiteMenu onEdit={() => setEditor(bite)} onAi={() => openAi(bite)} onRemove={() => setRemoving(bite)} />
              </div>
            </li>
          ))}
        </ul>
      )}

      {editor && <BiteEditor key={editor.id} bite={editor} onAi={() => openAi(editor)} onClose={() => setEditor(null)} />}

      {creating && (
        <NewBiteModal
          value={creating.value}
          connections={list?.connections ?? []}
          onClose={() => setCreating(null)}
          onCreatedByAi={(id) => {
            // Open what the AI made, to check it and try its lookup.
            setCreating(null);
            setIntent({ kind: "edit", id });
          }}
        />
      )}

      {aiBite && (
        <div className="bites-ai-sheet">
          <BiteChatSheet bite={aiBite} onClose={() => setAiFor(null)} />
        </div>
      )}

      {removing && (
        <Modal
          title={`Delete “${removing.name}”?`}
          description="Its values are no longer underlined and its lookups are gone. To keep it for later, turn it off instead."
          className="modal--compact"
          onClose={() => setRemoving(null)}
          footer={
            <>
              <ModalCancelButton />
              <button
                type="button"
                className="btn btn--danger btn--sm"
                onClick={() => {
                  const id = removing.id;
                  setRemoving(null);
                  if (aiFor === id) setAiFor(null);
                  void deleteBite(id).catch((err: Error) => setError(err.message));
                }}
              >
                Delete
              </button>
            </>
          }
        >
          {null}
        </Modal>
      )}
    </section>
  );
}

/** "orders.order_no +1 · 2 lookups", or why it doesn't underline here. */
function summary(bite: BiteView): string {
  const parts: string[] = [];
  if (bite.columns[0]) parts.push(`${bite.columns[0].table}.${bite.columns[0].column}${bite.columns.length > 1 ? ` +${bite.columns.length - 1}` : ""}`);
  parts.push(bite.lookups.length === 0 ? "No lookup" : `${bite.lookups.length} ${bite.lookups.length === 1 ? "lookup" : "lookups"}`);
  if (bite.enabled && !bite.underline) parts.push("not in this environment");
  if (!bite.enabled) parts.push("off");
  // Saved by the agent from a chat (the editor names the chat).
  if (bite.madeIn) parts.push("by Rye");
  return parts.join(" · ");
}

function BiteSwitch({ bite, onChange }: { bite: BiteView; onChange: (on: boolean) => void }) {
  return (
    <input
      type="checkbox"
      role="switch"
      className="settings-switch"
      checked={bite.enabled}
      aria-label={`Underline ${bite.name}`}
      title={bite.enabled ? "Turn off" : "Turn on"}
      onClick={(e) => e.stopPropagation()}
      onChange={(e) => onChange(e.target.checked)}
    />
  );
}

function BiteMenu({ onEdit, onAi, onRemove }: { onEdit: () => void; onAi: () => void; onRemove: () => void }) {
  return (
    <RowMenu
      label="Bite options"
      items={[
        { label: "Edit", icon: <Pencil size={15} />, onSelect: onEdit },
        { label: "Edit with AI", icon: <Sparkles size={15} />, onSelect: onAi },
        { label: "Delete", icon: <Trash2 size={15} />, onSelect: onRemove, danger: true },
      ]}
    />
  );
}

// ── The AI chats ─────────────────────────────────────────────────────────────

// The environment's connections reach the AI from the server (agent/loop.ts lists them for the bite author, as the
// main prompt's environment block does), so the suffixes below only name the mode and the bite.

const CREATE_SUGGESTIONS = [
  "Order numbers like ORD-AB123456, from the orders table",
  "Customer refs: CUS- then 6 digits",
  "Invoice ids, looked up in billing",
];

const EDIT_SUGGESTIONS: EditSuggestion[] = [
  { label: "Clearer description", prompt: "Write a clearer one-line description of what this is." },
  { label: "Find its columns", prompt: "Find the columns that hold these values and add them." },
  { label: "Add a lookup", prompt: "Add a lookup that shows its status and when it was last updated." },
  { label: "Tighten the shape", prompt: "Make the shape stricter so it doesn't match ordinary text." },
];

/** The definition as the AI is shown it, without the list's derived fields. */
function definitionText(bite: BiteView): string {
  const { name, description, recognizer, columns, lookups } = bite;
  return JSON.stringify({ name, description, recognizer, columns, lookups }, null, 2);
}

function NewBiteModal({ value, connections, onClose, onCreatedByAi }: { value?: string; connections: BitesConnection[]; onClose: () => void; onCreatedByAi: (id: number) => void }) {
  const form = useBiteDraft(null, value);
  const [saving, setSaving] = useState(false);
  const [error, setError] = useState<string | null>(null);

  async function create() {
    if (!form.canSave || saving) return;
    setSaving(true);
    setError(null);
    try {
      await createBite(bodyOf(form.draft));
      onClose();
    } catch (err) {
      setError(err instanceof Error ? err.message : String(err));
      setSaving(false);
    }
  }

  const systemSuffix = [
    "You are in BITE CREATION MODE.",
    "Create one new bite with save_bite_tool (without an id). Pass the user's example values as samples.",
  ].join("\n");

  return (
    <CreateResourceModal
      noun="Bite"
      skipPicker={Boolean(value)}
      pickTitle="New bite"
      writeTitle="New bite"
      writeDescription="What the value looks like, where it lives, and how to look one up."
      aiDescription="Describe the identifier and give an example or two. The AI may ask where it lives, then saves the bite."
      pickerWriteTitle="Fill in the form"
      pickerWriteDescription="Set its shape, columns and lookup yourself"
      pickerAiDescription="Describe it and give examples; the AI drafts it from your tables' names"
      submitLabel="Create bite"
      canSubmit={form.canSave}
      submitting={saving}
      writeHasProgress={form.started}
      onSubmitWrite={create}
      onClose={onClose}
      renderWriteForm={() => <BiteForm form={form} biteId="new" connections={connections} error={error} onSubmit={() => void create()} />}
      ai={{
        emptyTitle: "What identifier should Rye recognise?",
        suggestions: CREATE_SUGGESTIONS,
        placeholder: "Describe it, with an example value…",
        ariaLabel: "Describe the bite you want to create",
        systemSuffix,
        onEvent: async (event) => {
          if (event.type !== "tool_result" || !event.content) return;
          const match = /Bite created: (\d+)/.exec(String(event.content));
          if (!match) return;
          await reloadBites();
          onCreatedByAi(Number(match[1]));
          return true;
        },
      }}
    />
  );
}

function BiteChatSheet({ bite, onClose }: { bite: BiteView; onClose: () => void }) {
  const systemSuffix = [
    "You are in BITE EDITING MODE.",
    `Bite id: ${bite.id}`,
    `Bite name: "${bite.name}"`,
    `Change only this bite: always pass id=${bite.id} to save_bite_tool, with just the fields that change. Never create a new bite.`,
  ].join("\n");
  return (
    <AiEditorSheet
      kind="Bite"
      title={bite.name}
      content={definitionText(bite)}
      badgeText="Saves automatically"
      badgeTitle="Edits are written to this bite as soon as the AI makes them."
      placeholder="Ask the AI to change this bite…"
      ariaLabel="Ask the AI to edit this bite"
      systemSuffix={systemSuffix}
      buildFirstMessage={(text) => `Here is the bite as it is now:\n\n\`\`\`json\n${definitionText(bite)}\n\`\`\`\n\n---\n\n${text}`}
      suggestions={EDIT_SUGGESTIONS}
      onEvent={async (event) => {
        if (event.type === "tool_result" && event.content && /Bite updated: \d+/.test(String(event.content))) await reloadBites();
      }}
      onClose={onClose}
    />
  );
}

// ── The editor ───────────────────────────────────────────────────────────────

function BiteEditor({ bite, onAi, onClose }: { bite: BiteView; onAi: () => void; onClose: () => void }) {
  const { list } = useBites();
  const form = useBiteDraft(bite);
  const [saving, setSaving] = useState(false);
  const [error, setError] = useState<string | null>(null);
  // From the list as it is now: the chat is named once the list read after it was stored arrives.
  const madeIn = (list?.bites.find((b) => b.id === bite.id) ?? bite).madeIn;

  async function submit() {
    setSaving(true);
    setError(null);
    try {
      await updateBite(bite.id, { ...bodyOf(form.draft), enabled: bite.enabled });
      onClose();
    } catch (err) {
      setError(err instanceof Error ? err.message : String(err));
      setSaving(false);
    }
  }

  return (
    <Modal
      title={`Edit ${bite.name}`}
      description="What the value looks like, where it lives, and how to look one up."
      className="modal--wide bites-modal"
      onClose={onClose}
      lockBackdrop
      guardDismiss={form.dirty && !saving}
      guardMessage="This bite hasn't been saved. If you close now, what you entered will be lost."
      footer={
        <>
          <button
            type="button"
            className="btn btn--ghost btn--sm bites-ai-btn"
            onClick={onAi}
            disabled={form.dirty}
            title={form.dirty ? "Save or discard your changes first" : "Describe a change and the AI makes it"}
          >
            <Sparkles size={13} aria-hidden="true" /> Edit with AI
          </button>
          <ModalCancelButton />
          <button type="submit" form="bites-form" className="btn btn--primary btn--sm" disabled={saving || !form.canSave}>
            {saving ? "Saving…" : "Save"}
          </button>
        </>
      }
    >
      {madeIn && <MadeIn chat={madeIn} onOpen={onClose} />}
      <BiteForm form={form} biteId={bite.id} connections={list?.connections ?? []} error={error} onSubmit={() => void submit()} />
    </Modal>
  );
}

/** "Made by Rye in <chat>": a bite the agent saved in a chat (save_bite_tool), linking back to that chat. */
function MadeIn({ chat, onOpen }: { chat: { chatId: string; title: string }; onOpen: () => void }) {
  const href = `/c/${encodeURIComponent(chat.chatId)}`;
  return (
    <p className="bites-made-in">
      <Sparkles size={12} aria-hidden="true" /> Made by Rye in{" "}
      <a
        href={href}
        onClick={(e) => {
          if (e.metaKey || e.ctrlKey || e.shiftKey || e.button !== 0) return;
          e.preventDefault();
          onOpen();
          openAppPath(href);
        }}
      >
        {chat.title}
      </a>
    </p>
  );
}

function BiteForm({ form, biteId, connections: connectionList, error, onSubmit }: { form: BiteDraftState; biteId: number | "new"; connections: BitesConnection[]; error: string | null; onSubmit: () => void }) {
  const { draft, set, recognizer, problem } = form;
  const connections = connectionList.map((c) => c.name);
  const samples = draft.samples.split("\n").map((s) => s.trim()).filter(Boolean).slice(0, 20);
  const ordinary = problem ? [] : ordinaryMatches(recognizer);
  const setLookup = (i: number, patch: Partial<LookupDraft>) => set("lookups", draft.lookups.map((l, j) => (j === i ? { ...l, ...patch } : l)));
  const setColumn = (i: number, patch: Partial<BiteColumn>) => set("columns", draft.columns.map((c, j) => (j === i ? { ...c, ...patch } : c)));
  const isIp = draft.kind === "builtin" && draft.builtin === "ip";
  const firstConnection = connections[0] ?? "";

  return (
    <form
      id="bites-form"
      className="modal-form bites-form"
      onSubmit={(e) => {
        e.preventDefault();
        if (form.canSave) onSubmit();
      }}
    >
      {/* 1. Name and description */}
      <label className="form-label" htmlFor="bite-name">Name</label>
      <input id="bite-name" className="form-input" value={draft.name} maxLength={BITE_LIMITS.nameChars} onChange={(e) => set("name", e.target.value)} placeholder="Order number" autoFocus autoComplete="off" />
      <label className="form-label" htmlFor="bite-desc">Description <span className="form-label-hint">shown on its card, and to the agent when you ask about a value</span></label>
      <textarea id="bite-desc" className="form-input bites-desc" rows={2} value={draft.description} maxLength={BITE_LIMITS.descriptionChars} onChange={(e) => set("description", e.target.value)} placeholder="An order in the shop. The two letters are the region." />

      {/* 2. What it looks like */}
      <h3 className="bites-form-heading">What it looks like</h3>
      <div className="sop-diff-tabs bites-choice" role="radiogroup" aria-label="Kind of recognizer">
        {([["shape", "A shape"], ["builtin", "A built-in type"], ["regex", "A pattern"]] as const).map(([k, label]) => (
          <button key={k} type="button" role="radio" aria-checked={draft.kind === k} className={`sop-diff-tab${draft.kind === k ? " active" : ""}`} onClick={() => set("kind", k)}>
            {label}
          </button>
        ))}
      </div>

      {draft.kind === "shape" && (
        <>
          <label className="form-label" htmlFor="bite-prefixes">Starts with <span className="form-label-hint">one or more prefixes, separated by commas; none for a value without one</span></label>
          <input id="bite-prefixes" className="form-input bites-mono" value={draft.prefixes} onChange={(e) => set("prefixes", e.target.value)} placeholder="ORD-" autoComplete="off" spellCheck={false} />
          <span className="form-label">Then</span>
          <ol className="bites-parts">
            {draft.parts.map((p, i) => (
              <li key={i} className="bites-part">
                {"literal" in p ? (
                  <>
                    <span className="bites-part-kind">Fixed text</span>
                    <input className="form-input bites-mono bites-part-literal" aria-label={`Part ${i + 1}: fixed text`} value={p.literal} onChange={(e) => set("parts", draft.parts.map((q, j) => (j === i ? { literal: e.target.value } : q)))} />
                  </>
                ) : (
                  <>
                    <input className="form-input bites-num" type="number" min={1} max={64} aria-label={`Part ${i + 1}: at least`} value={p.min} onChange={(e) => set("parts", draft.parts.map((q, j) => (j === i ? { ...p, min: Number(e.target.value), max: Math.max(Number(e.target.value), p.max) } : q)))} />
                    <span className="bites-part-to">to</span>
                    <input className="form-input bites-num" type="number" min={1} max={64} aria-label={`Part ${i + 1}: at most`} value={p.max} onChange={(e) => set("parts", draft.parts.map((q, j) => (j === i ? { ...p, max: Number(e.target.value) } : q)))} />
                    <SelectMenu<ShapeChars>
                      className="bites-part-chars"
                      align="left"
                      label={`Part ${i + 1}: characters`}
                      value={p.chars}
                      onChange={(v) => set("parts", draft.parts.map((q, j) => (j === i ? { ...p, chars: v } : q)))}
                      options={SHAPE_CHARS.map((c) => ({ value: c, label: SHAPE_CHAR_LABELS[c][1] }))}
                    />
                  </>
                )}
                <button type="button" className="icon-btn faint" aria-label={`Remove part ${i + 1}`} title="Remove" disabled={draft.parts.length === 1} onClick={() => set("parts", draft.parts.filter((_, j) => j !== i))}>
                  <X size={13} />
                </button>
              </li>
            ))}
          </ol>
          <div className="bites-row-actions">
            <button type="button" className="btn btn--ghost btn--sm" onClick={() => set("parts", [...draft.parts, { chars: "digit", min: 4, max: 4 }])}><Plus size={12} /> Characters</button>
            <button type="button" className="btn btn--ghost btn--sm" onClick={() => set("parts", [...draft.parts, { literal: "-" }])}><Plus size={12} /> Fixed text</button>
          </div>
        </>
      )}

      {draft.kind === "builtin" && (
        <>
          <span className="form-label" id="bite-builtin-label">Type</span>
          <SelectMenu<BiteBuiltinType>
            id="bite-builtin"
            className="bites-select"
            align="left"
            value={draft.builtin}
            onChange={(v) => set("builtin", v)}
            label="Type"
            labelledBy="bite-builtin-label"
            options={BITE_BUILTIN_TYPES.map((t) => ({ value: t, label: BITE_BUILTIN_LABELS[t] }))}
          />
          {isIp && <p className="bites-hint">An IP address isn't looked up in a database: its card links out to {IP_LOOKUP_SITE}, opened only when you click it. IPs are underlined in tables, code and your messages, not in reply prose (version numbers look the same).</p>}
        </>
      )}

      {draft.kind === "regex" && (
        <>
          <label className="form-label" htmlFor="bite-pattern">Pattern <span className="form-label-hint">a JavaScript regular expression for one whole value</span></label>
          <input id="bite-pattern" className="form-input bites-mono" value={draft.pattern} onChange={(e) => set("pattern", e.target.value)} placeholder="ORD-[A-Z]{2}\d{6}" autoComplete="off" spellCheck={false} />
        </>
      )}

      {draft.kind !== "builtin" && (
        <div className="bites-options">
          <label className="bites-check">
            <input type="checkbox" checked={draft.ignoreCase} onChange={(e) => set("ignoreCase", e.target.checked)} />
            <span>Any case</span>
          </label>
          <div className="bites-check">
            <span id="bite-check-label">Check digit</span>
            <SelectMenu<BiteCheck | "">
              align="left"
              value={draft.check}
              onChange={(v) => set("check", v)}
              label="Check digit"
              labelledBy="bite-check-label"
              options={[
                { value: "", label: "None" },
                ...(Object.keys(BITE_CHECK_LABELS) as BiteCheck[]).map((c) => ({ value: c, label: BITE_CHECK_LABELS[c] })),
              ]}
            />
          </div>
        </div>
      )}

      <p className={`bites-shape-line${problem ? " is-problem" : ""}`} role={problem ? "alert" : undefined}>
        {problem ?? `Recognises: ${shapeLabel(recognizer)}`}
      </p>

      <label className="form-label" htmlFor="bite-samples">Examples <span className="form-label-hint">one per line, to check the shape</span></label>
      <textarea id="bite-samples" className="form-input bites-mono bites-samples" rows={3} value={draft.samples} onChange={(e) => set("samples", e.target.value)} placeholder="ORD-AB123456" spellCheck={false} />
      <ul className="bites-sample-list" aria-label="Examples checked">
        {samples.map((s, i) => {
          const ok = !problem && recognizes(recognizer, s);
          return (
            <li key={i} className={ok ? "is-match" : "is-miss"}>
              {ok ? <Check size={12} aria-hidden="true" /> : <X size={12} aria-hidden="true" />}
              <code>{s}</code>
              <span className="bites-sample-word">{ok ? "matches" : "doesn't match"}</span>
            </li>
          );
        })}
      </ul>
      {ordinary.length > 0 && (
        <p className="bites-warning" role="status">
          This also matches ordinary text such as {ordinary.slice(0, 3).map((o, i) => <React.Fragment key={o}>{i > 0 ? ", " : ""}<code>{o}</code></React.Fragment>)}. Add a prefix or a check so it doesn't underline those.
        </p>
      )}

      {/* 3. Where it lives */}
      <h3 className="bites-form-heading">Where it lives <span className="form-label-hint">columns that hold these values; told to the agent when you ask about one</span></h3>
      {draft.columns.length < BITE_LIMITS.columns && (
        <ColumnPicker
          connections={connectionList}
          picked={draft.columns}
          onPick={(c) => set("columns", [...draft.columns, c])}
        />
      )}
      {draft.columns.map((c, i) => (
        <div key={i} className="bites-column">
          <ConnectionSelect value={c.connection} connections={connections} label={`Column ${i + 1}: connection`} onChange={(v) => setColumn(i, { connection: v })} />
          <input className="form-input bites-mono" aria-label={`Column ${i + 1}: database`} placeholder="database" value={c.database} onChange={(e) => setColumn(i, { database: e.target.value })} />
          <input className="form-input bites-mono" aria-label={`Column ${i + 1}: table`} placeholder="table" value={c.table} onChange={(e) => setColumn(i, { table: e.target.value })} />
          <input className="form-input bites-mono" aria-label={`Column ${i + 1}: column`} placeholder="column" value={c.column} onChange={(e) => setColumn(i, { column: e.target.value })} />
          <button type="button" className="icon-btn faint" aria-label={`Remove column ${i + 1}`} title="Remove" onClick={() => set("columns", draft.columns.filter((_, j) => j !== i))}><X size={13} /></button>
        </div>
      ))}
      {draft.columns.length < BITE_LIMITS.columns && (
        <div className="bites-row-actions">
          <button type="button" className="btn btn--ghost btn--sm" onClick={() => set("columns", [...draft.columns, { connection: firstConnection, database: "", table: "", column: "" }])}><Plus size={12} /> Type a column</button>
        </div>
      )}

      {/* 4. How to look it up */}
      {!isIp && (
        <>
          <h3 className="bites-form-heading">How to look it up <span className="form-label-hint">read-only queries, tried in order; the first that finds a row answers</span></h3>
          {draft.lookups.map((l, i) => (
            <LookupEditor
              key={i}
              index={i}
              lookup={l}
              connections={connections}
              recognizer={recognizer}
              name={draft.name}
              biteId={biteId}
              onChange={(patch) => setLookup(i, patch)}
              onRemove={() => set("lookups", draft.lookups.filter((_, j) => j !== i))}
            />
          ))}
          {draft.lookups.length < BITE_LIMITS.lookups && (
            <div className="bites-row-actions">
              <button type="button" className="btn btn--ghost btn--sm" onClick={() => set("lookups", [...draft.lookups, newLookup(firstConnection, samples[0] ?? "")])}><Plus size={12} /> Lookup</button>
            </div>
          )}
        </>
      )}

      {error && <div className="settings-error" role="alert">{error}</div>}
    </form>
  );
}

// ── The column picker ────────────────────────────────────────────────────────

/** Columns of a table, the ones whose names hold a word of the query first, at most `limit`. */
function rankColumns(columns: Array<{ name: string; type: string }>, query: string, limit = 10) {
  const words = query.toLowerCase().split(/[^a-z0-9]+/).filter((w) => w.length > 1);
  const hits = (name: string) => {
    const n = name.toLowerCase().replace(/_/g, "");
    return words.filter((w) => n.includes(w)).length;
  };
  return [...columns].map((c, i) => ({ c, i, h: hits(c.name) })).sort((a, b) => b.h - a.h || a.i - b.i).slice(0, limit).map(({ c, h }) => ({ ...c, hit: h > 0 }));
}

/**
 * Search the knowledge map's catalog of table and column names and pick a column (docs/design/bites.md §8.1). The
 * catalog is read as it is: nothing is queried for it. Without one, a line says so and the typed fields remain.
 */
function ColumnPicker({ connections, picked, onPick }: { connections: BitesConnection[]; picked: BiteColumn[]; onPick: (c: BiteColumn) => void }) {
  const [query, setQuery] = useState("");
  const [answer, setAnswer] = useState<BiteCatalogResponse | null>(null);
  const [failed, setFailed] = useState(false);

  // Whether there is a catalog at all (an empty query answers that without searching), then a search per pause.
  const q = query.trim();
  useEffect(() => {
    const controller = new AbortController();
    const timer = window.setTimeout(() => {
      searchBiteCatalog(q, undefined, controller.signal)
        .then((a) => {
          setAnswer(a);
          setFailed(false);
        })
        .catch((err: Error) => {
          if (err.name !== "AbortError") setFailed(true);
        });
    }, q ? 200 : 0);
    return () => {
      controller.abort();
      window.clearTimeout(timer);
    };
  }, [q]);

  if (failed) return null;
  if (answer && !answer.available) {
    return (
      <p className="bites-hint bites-picker-note" title={answer.reason}>
        No table catalog to pick from yet: type the columns below.
      </p>
    );
  }

  // The catalog keeps connection names in lower case; show and save them as configured.
  const connectionName = (lower: string) => connections.find((c) => c.name.toLowerCase() === lower)?.name ?? lower;
  const has = (c: BiteColumn) => picked.some((p) => p.connection.toLowerCase() === c.connection.toLowerCase() && p.table === c.table && p.column === c.column && (p.database || "") === (c.database || ""));
  const tables = q && answer ? answer.tables : [];

  return (
    <div className="bites-picker">
      <label className="bites-picker-field">
        <Search size={13} aria-hidden="true" />
        <input
          className="bites-picker-input"
          type="search"
          value={query}
          onChange={(e) => setQuery(e.target.value)}
          placeholder="Find a column by table or column name…"
          aria-label="Find a column in your databases' catalog"
          autoComplete="off"
          spellCheck={false}
          onKeyDown={(e) => {
            if (e.key === "Enter") e.preventDefault();
            if (e.key === "Escape" && query) {
              e.preventDefault();
              e.stopPropagation();
              setQuery("");
            }
          }}
        />
      </label>
      {q && answer && (
        <div className="bites-picker-results" aria-live="polite">
          {tables.length === 0 ? (
            <p className="bites-hint">No table or column matches “{q}”.</p>
          ) : (
            <ul aria-label="Tables found">
              {tables.map((t) => {
                const connection = connectionName(t.connection);
                return (
                  <li key={`${t.connection}/${t.database}/${t.table}`} className="bites-picker-table">
                    <span className="bites-picker-where">
                      <span className="bites-picker-conn">{connection}</span>
                      {t.database && <span className="bites-picker-db">{t.database}.</span>}
                      <span className="bites-picker-name">{t.table}</span>
                    </span>
                    <span className="bites-picker-cols" role="group" aria-label={`Columns of ${t.table}`}>
                      {rankColumns(t.columns, q).map((c) => {
                        const column = { connection, database: t.database, table: t.table, column: c.name };
                        const on = has(column);
                        return (
                          <button
                            key={c.name}
                            type="button"
                            className={`bites-field-pick${c.hit ? " is-hit" : ""}${on ? " is-on" : ""}`}
                            disabled={on}
                            title={on ? "Added" : `Add ${t.table}.${c.name}${c.type ? ` (${c.type})` : ""}`}
                            onClick={() => {
                              onPick(column);
                              setQuery("");
                            }}
                          >
                            {on && <Check size={11} aria-hidden="true" />} {c.name}
                          </button>
                        );
                      })}
                    </span>
                  </li>
                );
              })}
            </ul>
          )}
        </div>
      )}
    </div>
  );
}

function ConnectionSelect({ value, connections, label, onChange }: { value: string; connections: string[]; label: string; onChange: (v: string) => void }) {
  // A connection only another environment has is kept as an option.
  const names = value && !connections.includes(value) ? [value, ...connections] : connections;
  return (
    <SelectMenu
      align="left"
      label={label}
      value={value}
      onChange={onChange}
      placeholder="No connections"
      findPlaceholder="Find a connection"
      options={names.map((n) => ({ value: n, label: n, detail: connections.includes(n) ? undefined : "not in this environment" }))}
    />
  );
}

function LookupEditor({
  index,
  lookup,
  connections,
  recognizer,
  name,
  biteId,
  onChange,
  onRemove,
}: {
  index: number;
  lookup: LookupDraft;
  connections: string[];
  recognizer: BiteRecognizer;
  name: string;
  biteId: number | "new";
  onChange: (patch: Partial<LookupDraft>) => void;
  onRemove: () => void;
}) {
  const [trying, setTrying] = useState(false);
  const [answer, setAnswer] = useState<{ result?: BiteLookupResult; error?: string } | null>(null);
  const n = index + 1;

  const run = async () => {
    setTrying(true);
    setAnswer(null);
    const res = await tryBiteLookup(biteId, {
      recognizer,
      name: name || "New bite",
      lookup: { connection: lookup.connection, database: lookup.database.trim(), sql: lookup.sql, fields: [], timeoutMs: Math.round(Number(lookup.timeoutSeconds || 5) * 1000) },
      value: lookup.tryValue.trim(),
      env: bitesEnv(),
    }).catch((err: Error) => ({ error: { error: err.message, code: "failed" as const } }));
    setAnswer("result" in res ? { result: res.result } : { error: res.error.error });
    setTrying(false);
  };

  const columns = answer?.result?.columns ?? [];
  const picked = new Set(lookup.fields.map((f) => f.column));

  return (
    <fieldset className="bites-lookup">
      <legend className="bites-lookup-legend">
        Lookup {n}
        <button type="button" className="icon-btn faint" aria-label={`Remove lookup ${n}`} title="Remove" onClick={onRemove}><X size={13} /></button>
      </legend>
      <div className="bites-lookup-where">
        <ConnectionSelect value={lookup.connection} connections={connections} label={`Lookup ${n}: connection`} onChange={(v) => onChange({ connection: v })} />
        <input className="form-input bites-mono" aria-label={`Lookup ${n}: database`} placeholder="default database" value={lookup.database} onChange={(e) => onChange({ database: e.target.value })} />
        <label className="bites-timeout">
          <span>Timeout</span>
          <input className="form-input bites-num" type="number" min={0.5} max={20} step={0.5} value={lookup.timeoutSeconds} onChange={(e) => onChange({ timeoutSeconds: e.target.value })} aria-label={`Lookup ${n}: timeout in seconds`} />
          <span>s</span>
        </label>
      </div>
      <label className="form-label" htmlFor={`bite-sql-${index}`}>Query <span className="form-label-hint">write <code>:value</code> where the value goes; it is always sent as a parameter</span></label>
      <textarea id={`bite-sql-${index}`} className="form-input bites-mono bites-sql" rows={4} value={lookup.sql} onChange={(e) => onChange({ sql: e.target.value })} spellCheck={false} />
      <span className="form-label">Show on the card</span>
      {lookup.fields.length === 0 && <p className="bites-hint">The answer's first columns. Try it to pick which.</p>}
      {lookup.fields.map((f, i) => (
        <div key={i} className="bites-field">
          <code className="bites-field-col">{f.column}</code>
          <input className="form-input" aria-label={`Label for ${f.column}`} value={f.label} onChange={(e) => onChange({ fields: lookup.fields.map((g, j) => (j === i ? { ...g, label: e.target.value } : g)) })} />
          <button type="button" className="icon-btn faint" aria-label={`Don't show ${f.column}`} title="Remove" onClick={() => onChange({ fields: lookup.fields.filter((_, j) => j !== i) })}><X size={13} /></button>
        </div>
      ))}
      <div className="bites-try">
        <input className="form-input bites-mono" aria-label={`Lookup ${n}: a value to try`} placeholder="A value to try" value={lookup.tryValue} onChange={(e) => onChange({ tryValue: e.target.value })} />
        <button type="button" className="btn btn--ghost btn--sm" disabled={trying || !lookup.tryValue.trim() || !lookup.connection} onClick={() => void run()}>
          {trying ? "Trying…" : "Try"}
        </button>
      </div>
      <div className="bites-try-answer" aria-live="polite">
        {answer?.error && <p className="settings-error">{answer.error}</p>}
        {answer?.result && (
          <>
            <p className="bites-hint">
              {answer.result.rows.length === 0 ? "No row found." : `${answer.result.more ? "More than 5" : answer.result.rows.length} ${answer.result.rows.length === 1 ? "row" : "rows"}`} · {answer.result.connection} · {answer.result.ms} ms
              {answer.result.rows[0] && ` · first: ${columns.slice(0, 3).map((c) => `${c} ${formatCell(answer.result!.rows[0][c])}`).join(", ")}`}
            </p>
            {columns.length > 0 && (
              <div className="bites-field-picks" role="group" aria-label="Columns to show">
                {columns.map((c) => (
                  <button
                    key={c}
                    type="button"
                    className={`bites-field-pick${picked.has(c) ? " is-on" : ""}`}
                    aria-pressed={picked.has(c)}
                    disabled={!picked.has(c) && lookup.fields.length >= BITE_LIMITS.fields}
                    onClick={() => onChange({ fields: picked.has(c) ? lookup.fields.filter((f) => f.column !== c) : [...lookup.fields, { column: c, label: labelFor(c) }] })}
                  >
                    {picked.has(c) && <Check size={11} aria-hidden="true" />} {c}
                  </button>
                ))}
              </div>
            )}
          </>
        )}
      </div>
    </fieldset>
  );
}

/** "placed_at" → "Placed at". */
const labelFor = (column: string) => {
  const words = column.replace(/[_-]+/g, " ").replace(/([a-z])([A-Z])/g, "$1 $2").trim().toLowerCase();
  return words ? words[0].toUpperCase() + words.slice(1) : column;
};
