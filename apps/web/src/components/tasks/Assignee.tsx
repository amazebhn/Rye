import React from "react";
import { Check, CircleDashed, User } from "lucide-react";
import { ASSIGNEE_ME, ASSIGNEE_RYE } from "@rye/shared";
import type { AgentRecord } from "../../utils/types";
import { useAgents } from "../../contexts/AgentContext";
import { firstName, useUserProfile } from "../../utils/profile";
import AgentAvatar from "../agents/AgentAvatar";
import CodeMenu from "../code/CodeMenu";

/*
 * Who a task is for (docs/design/tasks.md §1): nobody, you, Rye, or one of your agents. One small round picture
 * wherever a task is drawn (a row, a card, the search dialog), and one menu to choose from in the opened task.
 *
 * An agent's picture is the agent's own (`AgentAvatar`); Rye's is the app's mark; yours is your initial (from
 * Settings → Profile), or a person when no name is set. The picture only says whose the task is; a task given to
 * Rye or an agent also runs, and where that stands is drawn by tasks/TaskRun.tsx.
 */

/** Who an assignee is, in words: "You", "Rye", the agent's name, or "A removed agent" for an id nobody has now. */
export function assigneeName(assignee: string, agentById: ReadonlyMap<string, AgentRecord>): string {
  if (assignee === ASSIGNEE_ME) return "You";
  if (assignee === ASSIGNEE_RYE) return "Rye";
  return agentById.get(assignee)?.name ?? "A removed agent";
}

export function AssigneeAvatar({ assignee, size = 16, title }: { assignee: string; size?: 16 | 18 | 20; title?: string }) {
  const { agentById } = useAgents();
  const { name } = useUserProfile();
  const label = title ?? `For ${assigneeName(assignee, agentById)}`.replace("For You", "Yours");
  // `title=""`: the name is written beside it, so the picture says nothing more.
  const a11y = label ? ({ title: label, role: "img", "aria-label": label } as const) : ({ "aria-hidden": true } as const);
  const style = { "--assignee-size": `${size}px` } as React.CSSProperties;
  if (assignee === ASSIGNEE_ME) {
    const initial = firstName(name).slice(0, 1).toUpperCase();
    return (
      <span className="assignee assignee--me" style={style} {...a11y}>
        {initial || <User size={size - 6} aria-hidden="true" />}
      </span>
    );
  }
  if (assignee === ASSIGNEE_RYE) {
    return (
      <span className="assignee assignee--rye" style={style} {...a11y}>
        <img src="/rye.svg" alt="" width={size} height={size} />
      </span>
    );
  }
  const agent = agentById.get(assignee);
  if (!agent) {
    return (
      <span className="assignee assignee--gone" style={style} {...a11y}>
        <CircleDashed size={size - 4} aria-hidden="true" />
      </span>
    );
  }
  return (
    <span className="assignee" style={style} {...a11y}>
      <AgentAvatar agent={agent} size={size === 16 ? "xs" : "sm"} hideTooltip />
    </span>
  );
}

/** The opened task's "Assignee" field: a button showing who has it, opening the app's menu of who could. */
export function AssigneePicker({ assignee, onChange }: { assignee: string | null; onChange: (assignee: string | null) => void }) {
  const { agents, agentById } = useAgents();
  const choices: Array<{ value: string | null; label: string; detail?: string }> = [
    { value: null, label: "No one" },
    { value: ASSIGNEE_ME, label: "Me" },
    { value: ASSIGNEE_RYE, label: "Rye" },
    ...(agents ?? []).map((agent) => ({ value: agent.id, label: agent.name, detail: `@${agent.slug}` })),
  ];
  // An agent that has been deleted since stays shown (and choosable away from).
  if (assignee !== null && !choices.some((c) => c.value === assignee)) choices.push({ value: assignee, label: assigneeName(assignee, agentById) });
  const current = assignee === null ? "No one" : assignee === ASSIGNEE_ME ? "Me" : assigneeName(assignee, agentById);
  return (
    <CodeMenu
      label={`Assignee: ${current}`}
      title="Who it is for"
      align="left"
      triggerClassName={`task-field-button${assignee === null ? " is-empty" : ""}`}
      menuClassName="task-assignee-menu"
      gap={4}
      trigger={
        <>
          {assignee !== null && <AssigneeAvatar assignee={assignee} size={18} title="" />}
          <span>{current}</span>
        </>
      }
    >
      {(close) => (
        <>
          <p className="code-menu-heading">Assignee</p>
          {choices.map((choice) => (
            <button
              key={choice.value ?? "none"}
              type="button"
              role="menuitemradio"
              aria-checked={choice.value === assignee}
              className="sidebar-dropdown-item code-menu-check task-assignee-option"
              onClick={() => {
                close();
                if (choice.value !== assignee) onChange(choice.value);
              }}
            >
              <span className="task-assignee-who">
                {choice.value === null ? <span className="assignee assignee--none" aria-hidden="true" /> : <AssigneeAvatar assignee={choice.value} size={18} title="" />}
                <span>{choice.label}</span>
                {choice.detail && <span className="task-assignee-tag">{choice.detail}</span>}
              </span>
              {choice.value === assignee && <Check size={15} aria-hidden="true" />}
            </button>
          ))}
        </>
      )}
    </CodeMenu>
  );
}
