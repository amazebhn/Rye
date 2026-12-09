import React, { useEffect, useState } from "react";
import { Check, RefreshCw, Search, SlidersHorizontal } from "lucide-react";
import { useEnv, type EnvInfo } from "../../contexts/EnvContext";
import CodeMenu from "../code/CodeMenu";
import SubmenuRow from "../shared/SubmenuRow";
import { connectorState, connectorSummary, useConnectorStatus, type ConnectorStatus } from "../../utils/connectorStatus";
import { openAppPath, settingsPath } from "../../utils/routes";

type EnvKind = "prod" | "semi" | "qa";

function envKind(key: string): EnvKind {
  const k = key.toLowerCase();
  if (k.includes("prod")) return "prod";
  if (k.includes("semi") || k.includes("staging") || k.includes("stage")) return "semi";
  return "qa";
}

const STATE_WORDS = { ok: "Working", failing: "Failing", off: "Not set up" } as const;

/**
 * A ring of arcs, one per connection, in its state's colour (working green, failing red, not set up grey). Before the
 * first check: one faint ring. Nothing in the middle: the environment's name is beside it (the user dropped the dot
 * in the environment's colour, which the green "working" arcs made hard to read anyway).
 */
function StatusRing({ statuses, failed }: { statuses: ConnectorStatus[] | null; failed: boolean }) {
  const r = 7;
  const c = 2 * Math.PI * r;
  const n = statuses?.length ?? 0;
  const slot = n > 0 ? c / n : c;
  const gap = n > 1 ? Math.min(2.2, slot * 0.4) : 0;
  return (
    <svg className="env-status-ring" width="18" height="18" viewBox="0 0 18 18" aria-hidden="true">
      {n === 0 ? (
        <circle cx="9" cy="9" r={r} className={`env-status-arc ${failed ? "is-failing" : "is-pending"}`} />
      ) : (
        statuses!.map((s, i) => (
          <circle
            key={s.name}
            cx="9"
            cy="9"
            r={r}
            className={`env-status-arc is-${connectorState(s)}`}
            strokeDasharray={`${slot - gap} ${c - slot + gap}`}
            strokeDashoffset={-(i * slot + gap / 2)}
          />
        ))
      )}
    </svg>
  );
}

function checkedWords(at: number | null, checking: boolean): string {
  if (checking) return "Checking…";
  if (at === null) return "";
  const s = Math.round((Date.now() - at) / 1000);
  if (s < 10) return "Checked just now";
  if (s < 60) return `Checked ${s}s ago`;
  return `Checked ${Math.round(s / 60)}m ago`;
}

/** Past this many environments the list gets a field to narrow it. */
const FILTER_FROM = 8;

/**
 * The environments, in the submenu of the pill's menu: radio rows with each one's colour, name and what it overrides.
 * A long list gets a filter field first (focused when the list opens; ↓ moves into the rows).
 */
function EnvList({ envs, activeKey, onPick }: { envs: EnvInfo[]; activeKey: string; onPick: (key: string) => void }) {
  const [query, setQuery] = useState("");
  const q = query.trim().toLowerCase();
  const shown = q ? envs.filter((e) => e.name.toLowerCase().includes(q) || e.key.toLowerCase().includes(q)) : envs;
  return (
    <>
      {envs.length > FILTER_FROM && (
        <div className="env-status-filter">
          <Search size={14} aria-hidden="true" />
          <input
            data-submenu-focus
            type="text"
            value={query}
            placeholder="Find an environment"
            aria-label="Find an environment"
            onChange={(e) => setQuery(e.target.value)}
            onKeyDown={(e) => {
              if (e.key === "Enter" && shown.length > 0) {
                e.preventDefault();
                onPick(shown[0].key);
              }
            }}
          />
        </div>
      )}
      {shown.map((env) => (
        <button
          key={env.key}
          type="button"
          role="menuitemradio"
          aria-checked={env.key === activeKey}
          className="sidebar-dropdown-item env-status-env"
          onClick={() => onPick(env.key)}
        >
          <span className={`env-dot env-dot--${envKind(env.key)}`} aria-hidden="true" />
          <span className="env-status-env-name" title={env.name}>{env.name}</span>
          {env.overrides.length > 0 && (
            <span className="env-status-env-overrides" title={`Overrides ${env.overrides.join(", ")}`}>{env.overrides.join(", ")}</span>
          )}
          <Check size={14} className={env.key === activeKey ? "" : "is-hidden"} aria-hidden="true" />
        </button>
      ))}
      {shown.length === 0 && <p className="env-status-empty">No environment matches.</p>}
    </>
  );
}

interface Props {
  /** The chat's environment; falls back to the global default. */
  value?: string;
  /** Replaces the default global switch when provided. */
  onChange?: (key: string) => void;
}

/**
 * The chat header's environment and connections, a pill at the header's right before the actions: the status ring and
 * the environment's name, no chevron (the user's call), opening a menu with every
 * connection's state in full and the environment list. The connections checked are the chat's environment's. With one
 * environment it is the ring alone, and the menu has no list.
 */
export default function EnvStatus({ value, onChange }: Props = {}) {
  const { envs, activeEnv, refreshEnvs, switchEnv } = useEnv();

  useEffect(() => {
    refreshEnvs();
  }, [refreshEnvs]);

  const shownEnv = envs.find((e) => e.key === value) ?? activeEnv;
  const activeKey = shownEnv?.key ?? value ?? "default";
  const activeName = shownEnv?.name ?? "Default";
  const several = envs.length > 1;
  const { statuses, error, checkedAt, checking, refresh } = useConnectorStatus(activeKey);
  const summary = statuses ? connectorSummary(statuses) : error ? "Couldn't check the connections" : "Checking the connections";
  const failing = statuses?.some((s) => connectorState(s) === "failing") ?? false;

  return (
    <CodeMenu
      label={`${several ? `Environment: ${activeName}. ` : ""}Connections: ${summary}. Show details`}
      title={`${several ? `${activeName} · ` : ""}${summary}`}
      rootClassName="env-status"
      triggerClassName={`env-status-btn${several ? "" : " is-ring-only"}${failing ? " is-failing" : ""}`}
      menuClassName="env-status-menu"
      onOpenChange={(open) => { if (open) refresh(); }}
      trigger={
        <>
          <StatusRing statuses={statuses} failed={!!error && !statuses} />
          {several && <span className="env-status-name">{activeName}</span>}
        </>
      }
    >
      {(close) => (
        <>
          {several && (
            <>
              {/* One row opening the list beside the menu (the user: there may be many), so the connections stay
                  in view and the menu stays short. */}
              <SubmenuRow
                icon={<span className={`env-dot env-dot--${envKind(activeKey)}`} aria-hidden="true" />}
                label="Environment"
                value={activeName}
                valueTitle={activeName}
                menuLabel="Environments"
                className="env-status-env-row"
                subClassName="env-status-submenu"
                side="left"
              >
                {(closeList) => (
                  <EnvList
                    envs={envs}
                    activeKey={activeKey}
                    onPick={(key) => {
                      closeList();
                      (onChange ?? switchEnv)(key);
                    }}
                  />
                )}
              </SubmenuRow>
              <div className="sidebar-user-sep" role="separator" />
            </>
          )}
          <div className="env-status-head">
            <p className="code-menu-heading">Connections</p>
            <span className="env-status-checked" aria-live="polite">{checkedWords(checkedAt, checking)}</span>
          </div>
          {statuses === null ? (
            <p className="env-status-empty" title={error ?? undefined}>{error ? `Couldn't check: ${error}` : "Checking…"}</p>
          ) : statuses.length === 0 ? (
            <p className="env-status-empty">No connections to check.</p>
          ) : (
            <ul className="env-status-list">
              {statuses.map((s) => {
                const state = connectorState(s);
                return (
                  <li key={s.name} className={`env-status-row is-${state}`}>
                    <span className={`env-status-mark is-${state}`} aria-hidden="true" />
                    <span className="env-status-row-text">
                      <span className="env-status-row-name" title={s.name}>{s.name}</span>
                      {s.error && state === "failing" && <span className="env-status-row-error" title={s.error}>{s.error}</span>}
                    </span>
                    <span className="env-status-row-state">{STATE_WORDS[state]}</span>
                  </li>
                );
              })}
            </ul>
          )}
          <div className="sidebar-user-sep" role="separator" />
          <button type="button" role="menuitem" className="sidebar-dropdown-item" onClick={refresh}>
            <RefreshCw size={15} aria-hidden="true" className={checking ? "env-status-spin" : ""} />
            <span>Check again</span>
          </button>
          <button
            type="button"
            role="menuitem"
            className="sidebar-dropdown-item"
            onClick={() => { close(); openAppPath(settingsPath("tools")); }}
          >
            <SlidersHorizontal size={15} aria-hidden="true" />
            <span>Tools and connections…</span>
          </button>
        </>
      )}
    </CodeMenu>
  );
}
