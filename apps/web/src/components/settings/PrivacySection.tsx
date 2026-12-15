import React, { useEffect, useMemo, useState } from "react";
import { Plus, X } from "lucide-react";
import {
  DEFAULT_PII_SETTINGS,
  PII_COLUMN_CLASSES,
  PII_COLUMN_LABELS,
  PII_TYPES,
  PII_TYPE_INFO,
  piiEnvDefaultOn,
  type PiiColumnClass,
  type PiiColumnInfo,
  type PiiCustomPattern,
  type PiiDateMode,
  type PiiEmailForm,
  type PiiSettings,
  type PiiStrictness,
} from "@rye/shared";
import { savePiiSettings, usePiiOverview, type PiiEnvironment } from "../../utils/pii";
import { openAppPath, settingsPath } from "../../utils/routes";
import PiiExistingChats from "./PiiExistingChats";
import SelectMenu from "../shared/SelectMenu";

type SaveStatus = "idle" | "saving" | "saved";

const DATES: Array<{ key: PiiDateMode; name: string; desc: string }> = [
  { key: "off", name: "Off", desc: "Dates are left as they are. Masking them breaks most analysis." },
  { key: "birth", name: "Birth dates", desc: "Only database columns that hold a birth date." },
  { key: "all", name: "All dates", desc: "Every date keeps its year and loses its month and day: 2024-03-15 is sent as 2024-<DATE_…>." },
];

const EMAIL_FORMS: Array<{ key: PiiEmailForm; name: string; desc: string }> = [
  {
    key: "parts",
    name: "In parts",
    desc: "jane.doe@acme.com is sent as <EMAILPART_…>.<EMAILPART_…>@<DOMAIN_…>, so the model can use the name before the dot on its own (to look up a first name). Public providers like gmail.com stay visible.",
  },
  { key: "whole", name: "Whole", desc: "Each address is one token. The model can still take it apart inside SQL, but can't see its shape." },
];

const STRICTNESS: Array<{ key: PiiStrictness; name: string; desc: string }> = [
  { key: "block", name: "Block", desc: "The request is not sent, and the chat says why. An image is the usual case: Rye can't read what is in it." },
  { key: "warn", name: "Send and warn", desc: "The request is sent as it is, and the reply's details say what went unchecked." },
];

const DEFAULT_ENV: PiiEnvironment = { key: "default", name: "Default", connections: [] };

/** The token a custom pattern's values get, as the server names it: the name's letters, upper case. */
const tokenName = (name: string) => name.replace(/[^A-Za-z]/g, "").toUpperCase().slice(0, 20);
const columnKey = (c: Pick<PiiColumnInfo, "database" | "table" | "column">) => [c.database, c.table, c.column].filter(Boolean).join(".").toLowerCase();

/**
 * Settings → Privacy: PII mode (docs/design/pii-mode.md). Where it is on by default, what counts as personal data
 * (the built-in kinds, the user's own patterns per environment, database columns per connection), and what happens
 * when something can't be masked. Each chat's own switch is in its ⋯ menu; what each tool is given is on the Tools
 * page. Every control saves on its own, like the rest of Settings.
 */
export default function PrivacySection({ onStatus }: { onStatus: (status: SaveStatus) => void }) {
  const { overview, available } = usePiiOverview();
  const [status, setStatus] = useState<SaveStatus>("idle");
  const [error, setError] = useState<string | null>(null);

  useEffect(() => {
    if (status !== "saved") return;
    const timer = window.setTimeout(() => setStatus("idle"), 1800);
    return () => window.clearTimeout(timer);
  }, [status]);
  useEffect(() => { onStatus(status); }, [status, onStatus]);
  useEffect(() => () => onStatus("idle"), [onStatus]);

  /** Saves a change; false when the server refused it (the reason shows at the foot of the page and by the form that asked). */
  async function save(patch: Partial<PiiSettings>): Promise<string | null> {
    setStatus("saving");
    setError(null);
    try {
      await savePiiSettings(patch);
      setStatus("saved");
      return null;
    } catch (err) {
      const reason = err instanceof Error ? err.message : String(err);
      setError(reason);
      setStatus("idle");
      return reason;
    }
  }

  const settings = overview?.settings ?? DEFAULT_PII_SETTINGS;
  const environments = overview?.environments ?? [DEFAULT_ENV];
  const disabled = !overview;

  if (available === false) {
    return (
      <section className="settings-section" aria-labelledby="settings-privacy-title">
        <div className="settings-section-head">
          <h3 className="settings-section-title" id="settings-privacy-title">PII mode</h3>
        </div>
        <p className="settings-placeholder">This server doesn't have PII mode. Update and restart Rye's server to use it.</p>
      </section>
    );
  }

  return (
    <>
      <section className="settings-section" aria-labelledby="settings-privacy-title">
        <div className="settings-section-head">
          <h3 className="settings-section-title" id="settings-privacy-title">PII mode</h3>
          <p className="settings-section-desc">
            Hides personal data from hosted models. Values are replaced by tokens such as <code>&lt;EMAIL_k7_3&gt;</code> before
            anything leaves this machine, and put back in what you read and in what local tools are given. It catches structured
            data reliably: emails, phone numbers, cards, IBANs, and database columns that hold personal data. It does not yet
            catch names or addresses written in free text, and what a model is told about someone can still identify them. This
            lowers what a provider sees; it does not make data anonymous.
          </p>
        </div>
        <div className="settings-task-list">
          {environments.map((env) => (
            <div className="settings-task" key={env.key}>
              <label className="settings-task-text" htmlFor={`settings-pii-default-${env.key}`}>
                <span className="settings-task-name">On by default in {env.key === "default" ? "the default environment" : env.name}</span>
                <span className="settings-task-desc">
                  New chats {env.key === "default" ? "outside any environment" : `in ${env.name}`} start in PII mode. Any chat can be switched from its ⋯ menu.
                </span>
              </label>
              <input
                id={`settings-pii-default-${env.key}`}
                type="checkbox"
                role="switch"
                className="settings-switch"
                checked={piiEnvDefaultOn(settings.defaults, env.key)}
                disabled={disabled}
                onChange={(e) => void save({ defaults: { ...settings.defaults, [env.key]: e.target.checked } })}
              />
            </div>
          ))}
        </div>
        <p className="settings-list-foot">
          Code sessions are never in PII mode: a coding agent reads the repository itself, which Rye can't filter. Quick chat follows
          its environment's default.
        </p>
      </section>

      <PiiExistingChats disabled={disabled} />

      <section className="settings-section" aria-labelledby="settings-privacy-types-title">
        <div className="settings-section-head">
          <h3 className="settings-section-title" id="settings-privacy-types-title">What counts as personal data</h3>
          <p className="settings-section-desc">Each kind is checked before it is masked (a card by its checksum, an IBAN by its own), so ordinary numbers are left alone.</p>
        </div>
        <div className="settings-task-list">
          {PII_TYPES.map((key) => (
            <React.Fragment key={key}>
              <div className="settings-task">
                <label className="settings-task-text" htmlFor={`settings-pii-type-${key}`}>
                  <span className="settings-task-name">{PII_TYPE_INFO[key].label}</span>
                  <span className="settings-task-desc">{PII_TYPE_INFO[key].hint}</span>
                </label>
                <input
                  id={`settings-pii-type-${key}`}
                  type="checkbox"
                  role="switch"
                  className="settings-switch"
                  checked={settings.types[key]}
                  disabled={disabled}
                  onChange={(e) => void save({ types: { ...settings.types, [key]: e.target.checked } })}
                />
              </div>
              {key === "email" && <EmailFormRow settings={settings} disabled={disabled || !settings.types.email} save={save} />}
            </React.Fragment>
          ))}
          <div className="settings-task">
            <div className="settings-task-text">
              <span className="settings-task-name" id="settings-pii-dates-label">Dates</span>
              <span className="settings-task-desc">{DATES.find((d) => d.key === settings.dates)?.desc}</span>
            </div>
            <div className="sop-diff-tabs" role="radiogroup" aria-labelledby="settings-pii-dates-label">
              {DATES.map((d) => (
                <button
                  key={d.key}
                  type="button"
                  role="radio"
                  aria-checked={settings.dates === d.key}
                  className={`sop-diff-tab${settings.dates === d.key ? " active" : ""}`}
                  disabled={disabled}
                  onClick={() => void save({ dates: d.key })}
                >
                  {d.name}
                </button>
              ))}
            </div>
          </div>
        </div>
      </section>

      <PatternsSection settings={settings} environments={environments} disabled={disabled} save={save} />
      <ColumnsSection settings={settings} environments={environments} columns={overview?.columns ?? []} disabled={disabled} save={save} />

      <section className="settings-section" aria-labelledby="settings-privacy-strict-title">
        <div className="settings-section-head">
          <h3 className="settings-section-title" id="settings-privacy-strict-title">When something can't be masked</h3>
        </div>
        <div className="settings-task-list">
          <div className="settings-task">
            <div className="settings-task-text">
              <span className="settings-task-name" id="settings-pii-strict-label">What Rye does</span>
              <span className="settings-task-desc">{STRICTNESS.find((s) => s.key === settings.strictness)?.desc}</span>
            </div>
            <div className="sop-diff-tabs" role="radiogroup" aria-labelledby="settings-pii-strict-label">
              {STRICTNESS.map((s) => (
                <button
                  key={s.key}
                  type="button"
                  role="radio"
                  aria-checked={settings.strictness === s.key}
                  className={`sop-diff-tab${settings.strictness === s.key ? " active" : ""}`}
                  disabled={disabled}
                  onClick={() => void save({ strictness: s.key })}
                >
                  {s.name}
                </button>
              ))}
            </div>
          </div>
          <div className="settings-task">
            <label className="settings-task-text" htmlFor="settings-pii-local">
              <span className="settings-task-name">Mask for local models too</span>
              <span className="settings-task-desc">
                Off: a reply from a local (Ollama) model never leaves this machine, so the model is given the real values. On: it gets tokens like a hosted one.
              </span>
            </label>
            <input
              id="settings-pii-local"
              type="checkbox"
              role="switch"
              className="settings-switch"
              checked={settings.maskLocalModels}
              disabled={disabled}
              onChange={(e) => void save({ maskLocalModels: e.target.checked })}
            />
          </div>
          <div className="settings-task">
            <div className="settings-task-text">
              <span className="settings-task-name">What each tool is given</span>
              <span className="settings-task-desc">Tools that run on this machine get the real values; tools that reach outside it get the tokens. Set per tool group and MCP server.</span>
            </div>
            <button type="button" className="btn btn--sm btn--ghost" onClick={() => openAppPath(settingsPath("tools"))}>Open Tools</button>
          </div>
        </div>
        <p className={`settings-decision-status ${overview?.vault.vault === "error" ? "is-missing" : overview?.vault.vault === "ready" ? "is-ok" : ""}`}>
          {vaultLine(overview?.vault)}
        </p>
        {error && <p className="settings-decision-status is-missing" role="alert">{error}</p>}
      </section>
    </>
  );
}

function vaultLine(vault: { vault: "none" | "ready" | "error"; key: string | null; error?: string } | undefined): string {
  if (!vault) return "Loading…";
  if (vault.vault === "none") return "No vault yet. The file that maps tokens to values (pii-vault.db in Rye's data folder) is created the first time a chat is in PII mode.";
  if (vault.vault === "error") return `The vault can't be opened (${vault.error ?? "unknown error"}). Until it can, every chat counts as being in PII mode and nothing can be masked.`;
  const where = vault.key === "keychain" ? "in the macOS Keychain" : vault.key === "file" ? "in a file beside it that only you can read" : "in memory only";
  return `Values are kept encrypted in pii-vault.db in Rye's data folder, per chat; the key is ${where}. A deleted chat's values go with it.`;
}

interface PartProps {
  settings: PiiSettings;
  environments: PiiEnvironment[];
  disabled: boolean;
  save: (patch: Partial<PiiSettings>) => Promise<string | null>;
}

/** The user's own patterns (customer ids, order references), per environment. The default environment's apply everywhere. */
/** How an email address is masked: its parts, or one token. Under the email switch, disabled while emails aren't masked. */
function EmailFormRow({ settings, disabled, save }: Pick<PartProps, "settings" | "disabled" | "save">) {
  const form = settings.emailForm ?? "parts";
  return (
    <div className="settings-task">
      <div className="settings-task-text">
        <span className="settings-task-name" id="settings-pii-email-form-label">Email addresses are masked</span>
        <span className="settings-task-desc">{EMAIL_FORMS.find((f) => f.key === form)?.desc}</span>
      </div>
      <div className="sop-diff-tabs" role="radiogroup" aria-labelledby="settings-pii-email-form-label">
        {EMAIL_FORMS.map((f) => (
          <button
            key={f.key}
            type="button"
            role="radio"
            aria-checked={form === f.key}
            className={`sop-diff-tab${form === f.key ? " active" : ""}`}
            disabled={disabled}
            onClick={() => void save({ emailForm: f.key })}
          >
            {f.name}
          </button>
        ))}
      </div>
    </div>
  );
}

function PatternsSection({ settings, environments, disabled, save }: PartProps) {
  const [env, setEnv] = useState("default");
  const [name, setName] = useState("");
  const [pattern, setPattern] = useState("");
  const [ignoreCase, setIgnoreCase] = useState(false);
  const [problem, setProblem] = useState<string | null>(null);
  const envKey = environments.some((e) => e.key === env) ? env : "default";
  const own = settings.patterns[envKey] ?? [];
  const inherited = envKey === "default" ? [] : (settings.patterns.default ?? []);

  const write = (list: PiiCustomPattern[]) => save({ patterns: { ...settings.patterns, [envKey]: list } });
  async function add(e: React.FormEvent) {
    e.preventDefault();
    if (!name.trim() || !pattern) return;
    const reason = await write([...own, { name: name.trim(), pattern, ...(ignoreCase ? { ignoreCase: true } : {}) }]);
    setProblem(reason);
    if (reason !== null) return;
    setName("");
    setPattern("");
    setIgnoreCase(false);
  }

  return (
    <section className="settings-section" aria-labelledby="settings-privacy-patterns-title">
      <div className="settings-section-head">
        <h3 className="settings-section-title" id="settings-privacy-patterns-title">Your own patterns</h3>
        <p className="settings-section-desc">
          Regular expressions for things only you know are personal: customer ids, order references. A match becomes a token named after the pattern.
        </p>
      </div>
      <div className="settings-task-list">
        {environments.length > 1 && (
          <div className="settings-task">
            <div className="settings-task-text">
              <span className="settings-task-name" id="settings-pii-pattern-env-label">Environment</span>
              <span className="settings-task-desc">Patterns in the default environment apply in every environment.</span>
            </div>
            <div className="settings-decision-control">
              <SelectMenu
                id="settings-pii-pattern-env"
                value={envKey}
                disabled={disabled}
                onChange={(v) => { setEnv(v); setProblem(null); }}
                label="Environment"
                labelledBy="settings-pii-pattern-env-label"
                findPlaceholder="Find an environment"
                options={environments.map((e) => ({ value: e.key, label: e.name }))}
              />
            </div>
          </div>
        )}
        {inherited.map((p) => (
          <div className="settings-task settings-privacy-item" key={`default:${p.name}`}>
            <span className="settings-privacy-name">{p.name}</span>
            <code className="settings-privacy-code">{p.pattern}</code>
            <span className="skill-badge skill-badge--muted">From Default</span>
          </div>
        ))}
        {own.map((p, i) => (
          <div className="settings-task settings-privacy-item" key={`${envKey}:${p.name}`}>
            <span className="settings-privacy-name" title={`Masked as <${tokenName(p.name)}_…>`}>{p.name}</span>
            <code className="settings-privacy-code">{p.pattern}</code>
            {p.ignoreCase && <span className="skill-badge skill-badge--muted">Any case</span>}
            <button type="button" className="icon-btn settings-privacy-remove" aria-label={`Remove the pattern ${p.name}`} title="Remove" disabled={disabled} onClick={() => void write(own.filter((_, at) => at !== i))}>
              <X size={14} aria-hidden="true" />
            </button>
          </div>
        ))}
        {own.length === 0 && inherited.length === 0 && (
          <div className="settings-task"><span className="settings-task-desc">No patterns yet.</span></div>
        )}
        <form className="settings-task settings-privacy-add" onSubmit={(e) => void add(e)}>
          <input className="form-input settings-privacy-add-name" value={name} maxLength={40} placeholder="Name, e.g. Customer id" aria-label="Pattern name" disabled={disabled} onChange={(e) => setName(e.target.value)} />
          <input className="form-input settings-privacy-add-pattern" value={pattern} maxLength={500} placeholder="Pattern, e.g. CUS-\d{6}" aria-label="Regular expression" spellCheck={false} autoCapitalize="off" autoCorrect="off" disabled={disabled} onChange={(e) => setPattern(e.target.value)} />
          <label className="settings-privacy-check">
            <input type="checkbox" checked={ignoreCase} disabled={disabled} onChange={(e) => setIgnoreCase(e.target.checked)} />
            <span>Any case</span>
          </label>
          <button type="submit" className="btn btn--sm btn--ghost" disabled={disabled || !name.trim() || !pattern}>
            <Plus size={13} aria-hidden="true" /> Add
          </button>
        </form>
      </div>
      {problem && <p className="settings-decision-status is-missing" role="alert">{problem}</p>}
    </section>
  );
}

/** What each database column holds, per connection: what Rye worked out, and what the user says instead. */
function ColumnsSection({ settings, environments, columns, disabled, save }: PartProps & { columns: PiiColumnInfo[] }) {
  const connections = useMemo(() => {
    const names = new Set<string>();
    for (const env of environments) for (const c of env.connections) names.add(c);
    for (const c of columns) names.add(c.connection);
    for (const c of Object.keys(settings.columns)) names.add(c);
    return [...names].sort();
  }, [environments, columns, settings.columns]);
  const [connection, setConnection] = useState("");
  const [path, setPath] = useState("");
  const [cls, setCls] = useState<PiiColumnClass>("other");
  const [problem, setProblem] = useState<string | null>(null);
  const chosen = connections.includes(connection) ? connection : (connections[0] ?? "");

  /** Sets, or with `undefined` clears, the user's answer for one column. */
  function setOverride(conn: string, key: string, next: PiiColumnClass | undefined) {
    const forConn = { ...(settings.columns[conn] ?? {}) };
    // A short path (table.column) and the full one name the same column: only one is kept.
    for (const existing of Object.keys(forConn)) if (existing === key || key.endsWith(`.${existing}`) || existing.endsWith(`.${key}`)) delete forConn[existing];
    if (next !== undefined) forConn[key] = next;
    return save({ columns: { ...settings.columns, [conn]: forConn } });
  }

  async function add(e: React.FormEvent) {
    e.preventDefault();
    const key = path.trim().toLowerCase();
    if (!chosen || !key) return;
    const reason = await setOverride(chosen, key, cls);
    setProblem(reason);
    if (reason === null) setPath("");
  }

  return (
    <section className="settings-section" aria-labelledby="settings-privacy-columns-title">
      <div className="settings-section-head">
        <h3 className="settings-section-title" id="settings-privacy-columns-title">Database columns</h3>
        <p className="settings-section-desc">
          Names and addresses are found by the column they come from. Rye decides once per column, from its name or its values, and masks every value in it.
          Change what it decided here, per connection.
        </p>
      </div>
      <div className="settings-task-list">
        {columns.length === 0 && (
          <div className="settings-task">
            <span className="settings-task-desc">Nothing yet. Columns appear here once a chat in PII mode has queried or described their table.</span>
          </div>
        )}
        {columns.map((c) => {
          const key = columnKey(c);
          const id = `settings-pii-col-${c.connection}-${key}`;
          return (
            <div className="settings-task settings-privacy-item" key={`${c.connection}:${key}`}>
              <div className="settings-task-text">
                <span className="settings-task-name settings-privacy-column" id={`${id}-label`}>{c.table}.{c.column}</span>
                <span className="settings-task-desc">
                  {c.connection}{c.database ? ` · ${c.database}` : ""}
                  {c.detected !== "none" ? ` · found by its ${c.reason === "name" ? "name" : "values"}` : " · set by you"}
                </span>
              </div>
              <div className="settings-decision-control">
                <SelectMenu<PiiColumnClass | "">
                  id={id}
                  className="settings-privacy-select"
                  findAt={PII_COLUMN_CLASSES.length}
                  value={c.override ?? ""}
                  disabled={disabled}
                  onChange={(v) => void setOverride(c.connection, key, v === "" ? undefined : v)}
                  label={`${c.table}.${c.column}`}
                  labelledBy={`${id}-label`}
                  options={[
                    { value: "", label: `${c.detected !== "none" ? PII_COLUMN_LABELS[c.detected] : "Not personal data"} (as found)` },
                    ...PII_COLUMN_CLASSES.filter((k) => k !== c.detected).map((k) => ({ value: k, label: PII_COLUMN_LABELS[k] })),
                  ]}
                />
              </div>
            </div>
          );
        })}
        <form className="settings-task settings-privacy-add" onSubmit={(e) => void add(e)}>
          <SelectMenu
            className="settings-privacy-add-conn"
            align="left"
            value={chosen}
            label="Connection"
            placeholder="No connections"
            disabled={disabled || connections.length === 0}
            onChange={setConnection}
            findPlaceholder="Find a connection"
            options={connections.map((c) => ({ value: c, label: c }))}
          />
          <input className="form-input settings-privacy-add-pattern" value={path} maxLength={200} placeholder="table.column" aria-label="Column, as table.column" spellCheck={false} autoCapitalize="off" autoCorrect="off" disabled={disabled || connections.length === 0} onChange={(e) => setPath(e.target.value)} />
          <SelectMenu<PiiColumnClass>
            className="settings-privacy-select"
            findAt={PII_COLUMN_CLASSES.length}
            value={cls}
            label="What the column holds"
            disabled={disabled || connections.length === 0}
            onChange={setCls}
            options={PII_COLUMN_CLASSES.map((k) => ({ value: k, label: PII_COLUMN_LABELS[k] }))}
          />
          <button type="submit" className="btn btn--sm btn--ghost" disabled={disabled || !chosen || !path.trim()}>
            <Plus size={13} aria-hidden="true" /> Add
          </button>
        </form>
      </div>
      {problem && <p className="settings-decision-status is-missing" role="alert">{problem}</p>}
    </section>
  );
}
