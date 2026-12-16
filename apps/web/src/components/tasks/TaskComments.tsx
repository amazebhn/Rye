import React, { useCallback, useEffect, useLayoutEffect, useRef, useState } from "react";
import ReactMarkdown, { type Components } from "react-markdown";
import remarkGfm from "remark-gfm";
import { ArrowUp, MessageSquare, MoreHorizontal } from "lucide-react";
import { ASSIGNEE_ME, type Task, type TaskComment } from "@rye/shared";
import CodeMenu from "../code/CodeMenu";
import { useAgents } from "../../contexts/AgentContext";
import { addTaskComment, deleteTaskComment, editTaskComment, taskComments, whenLabelFull } from "../../utils/tasksApi";
import { AssigneeAvatar, assigneeName } from "./Assignee";

/*
 * A task's comments (the opened task, between its notes and runs and its activity): a thread written by you or by an
 * agent, oldest first, newest last, with a composer at the foot.
 *
 * - **An agent reports here** (`update_task_tool` with `comment`) instead of rewriting your notes, so its progress
 *   is a line in a thread you can read, under its name and picture.
 * - **Enter adds, Shift+Enter is a new line**; the box grows with what is typed. Markdown is drawn plainly (no
 *   headings at reply size, no images).
 * - **Edit and delete your own** from a comment's ⋯; an agent's comment can be deleted (it is your list), not
 *   edited. Deleting asks once, in place.
 * - The thread is read again whenever its comments change anywhere (`task.commentsAt`: another tab, an agent).
 */

const PAGE = 30;

/** What was typed and not yet added, per task, so showing another task and coming back keeps it. */
const drafts = new Map<number, string>();

const MARKDOWN_PLUGINS = [remarkGfm];
const MARKDOWN_COMPONENTS: Components = {
  a: ({ node: _node, ...props }) => <a {...props} target="_blank" rel="noreferrer noopener" />,
};

/** A textarea that grows with its text. */
function useGrow(ref: React.RefObject<HTMLTextAreaElement | null>, value: string) {
  useLayoutEffect(() => {
    const el = ref.current;
    if (!el) return;
    el.style.height = "auto";
    el.style.height = `${el.scrollHeight + 2}px`;
  }, [ref, value]);
}

function CommentEditor({
  initial,
  onSave,
  onCancel,
}: {
  initial: string;
  onSave: (body: string) => Promise<void>;
  onCancel: () => void;
}) {
  const [text, setText] = useState(initial);
  const [busy, setBusy] = useState(false);
  const ref = useRef<HTMLTextAreaElement>(null);
  useGrow(ref, text);
  useEffect(() => {
    const el = ref.current;
    if (!el) return;
    el.focus();
    el.setSelectionRange(el.value.length, el.value.length);
  }, []);
  const save = () => {
    if (!text.trim() || busy) return;
    if (text === initial) return onCancel();
    setBusy(true);
    void onSave(text).finally(() => setBusy(false));
  };
  return (
    <div className="task-comment-edit">
      <textarea
        ref={ref}
        className="task-comment-input"
        value={text}
        rows={1}
        aria-label="Edit comment"
        onChange={(e) => setText(e.target.value)}
        onKeyDown={(e) => {
          if (e.key === "Enter" && !e.shiftKey && !e.nativeEvent.isComposing) {
            e.preventDefault();
            save();
          } else if (e.key === "Escape") {
            e.preventDefault();
            e.stopPropagation();
            onCancel();
          }
        }}
      />
      <div className="task-comment-edit-actions">
        <button type="button" className="task-run-btn" onClick={onCancel}>Cancel</button>
        <button type="button" className="task-run-btn task-comment-save" onClick={save} disabled={busy || !text.trim()}>Save</button>
      </div>
    </div>
  );
}

interface Clock {
  now: number;
  timeZone: string;
}

function Comment({ task, comment, onChanged, now, timeZone }: { task: Task; comment: TaskComment; onChanged: () => void } & Clock) {
  const { agentById } = useAgents();
  const [editing, setEditing] = useState(false);
  const [confirming, setConfirming] = useState(false);
  const [error, setError] = useState<string | null>(null);
  const mine = comment.author === "user";
  const who = mine ? "You" : assigneeName(comment.author, agentById);
  const remove = () => {
    setError(null);
    void deleteTaskComment(task.id, comment.id).then(onChanged, (err: unknown) => setError(err instanceof Error ? err.message : "Couldn't delete it."));
  };
  return (
    <li className={`task-comment${mine ? "" : " is-agent"}`}>
      <AssigneeAvatar assignee={mine ? ASSIGNEE_ME : comment.author} size={20} title="" />
      <div className="task-comment-main">
        <div className="task-comment-head">
          <span className="task-comment-who">{who}</span>
          <time dateTime={new Date(comment.at).toISOString()}>{whenLabelFull(comment.at, false, Math.max(now, comment.at), timeZone)}</time>
          {comment.editedAt !== null && <span className="task-comment-edited">edited</span>}
          {!editing && (
            <span className="task-comment-menu">
              <CodeMenu label="Comment actions" title="More" align="right" gap={4} menuClassName="task-comment-pop" triggerClassName="board-card-more" trigger={<MoreHorizontal size={15} aria-hidden="true" />}>
                {(close) => (
                  <>
                    {mine && (
                      <button type="button" role="menuitem" className="sidebar-dropdown-item" onClick={() => { close(); setConfirming(false); setEditing(true); }}>
                        Edit
                      </button>
                    )}
                    <button type="button" role="menuitem" className="sidebar-dropdown-item" onClick={() => { close(); setConfirming(true); }}>
                      Delete…
                    </button>
                  </>
                )}
              </CodeMenu>
            </span>
          )}
        </div>
        {editing ? (
          <CommentEditor
            initial={comment.body}
            onCancel={() => setEditing(false)}
            onSave={(body) =>
              editTaskComment(task.id, comment.id, body).then(
                () => {
                  setEditing(false);
                  onChanged();
                },
                (err: unknown) => setError(err instanceof Error ? err.message : "Couldn't save it."),
              )
            }
          />
        ) : (
          <div className="task-comment-body">
            <ReactMarkdown remarkPlugins={MARKDOWN_PLUGINS} components={MARKDOWN_COMPONENTS} disallowedElements={["img"]} unwrapDisallowed>
              {comment.body}
            </ReactMarkdown>
          </div>
        )}
        {confirming && (
          <div className="task-comment-confirm" role="alert">
            <span>{mine ? "Delete this comment?" : `Delete ${who}'s comment?`}</span>
            <button type="button" className="task-run-btn" onClick={() => setConfirming(false)}>Cancel</button>
            <button type="button" className="task-run-btn task-comment-delete" onClick={remove}>Delete</button>
          </div>
        )}
        {error && <p className="task-comment-error" role="alert">{error}</p>}
      </div>
    </li>
  );
}

export default function TaskComments({ task, now, timeZone }: { task: Task } & Clock) {
  const [comments, setComments] = useState<TaskComment[] | null>(null);
  const [earlier, setEarlier] = useState(0);
  const [text, setText] = useState(() => drafts.get(task.id) ?? "");
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState<string | null>(null);
  const inputRef = useRef<HTMLTextAreaElement>(null);
  // How many are shown, so a re-read after a change keeps the earlier ones the reader opened.
  const shown = useRef(PAGE);
  useGrow(inputRef, text);

  // Another task in the same sheet: its own thread and draft.
  useEffect(() => {
    setComments(null);
    setEarlier(0);
    setText(drafts.get(task.id) ?? "");
    setError(null);
    shown.current = PAGE;
  }, [task.id]);

  const load = useCallback((signal?: AbortSignal) => {
    taskComments(task.id, { limit: Math.max(PAGE, shown.current), signal })
      .then((page) => {
        setComments(page.comments);
        setEarlier(page.earlier);
      })
      .catch(() => {});
  }, [task.id]);

  // Read again whenever the comments change, here or anywhere else.
  useEffect(() => {
    if (task.comments === 0 && task.commentsAt === 0) {
      setComments([]);
      setEarlier(0);
      return;
    }
    const controller = new AbortController();
    load(controller.signal);
    return () => controller.abort();
  }, [load, task.comments, task.commentsAt]);

  const showEarlier = () => {
    const first = comments?.[0];
    if (!first) return;
    void taskComments(task.id, { before: first.id, limit: PAGE }).then((page) => {
      setComments((current) => [...page.comments, ...(current ?? [])]);
      setEarlier(page.earlier);
      shown.current += page.comments.length;
    }, () => {});
  };

  const setDraft = (value: string) => {
    setText(value);
    if (value) drafts.set(task.id, value);
    else drafts.delete(task.id);
  };

  const add = () => {
    const body = text;
    if (!body.trim() || busy) return;
    setBusy(true);
    setError(null);
    void addTaskComment(task.id, body)
      .then((comment) => {
        setDraft("");
        setComments((current) => [...(current ?? []), comment]);
        shown.current += 1;
      }, (err: unknown) => setError(err instanceof Error ? err.message : "Couldn't add it."))
      .finally(() => setBusy(false));
  };

  const count = comments === null ? task.comments : comments.length + earlier;
  return (
    <section className="task-comments" aria-label="Comments">
      <div className="task-comments-head">
        <span className="task-field-label">
          <MessageSquare size={13} aria-hidden="true" />
          Comments
          {count > 0 && <span className="task-comments-count">{count}</span>}
        </span>
      </div>
      {earlier > 0 && (
        <button type="button" className="task-comments-earlier" onClick={showEarlier}>
          Show {earlier} earlier {earlier === 1 ? "comment" : "comments"}
        </button>
      )}
      {comments && comments.length > 0 && (
        <ol className="task-comments-list">
          {comments.map((comment) => (
            <Comment key={comment.id} task={task} comment={comment} onChanged={() => load()} now={now} timeZone={timeZone} />
          ))}
        </ol>
      )}
      <div className="task-comment-compose">
        <textarea
          ref={inputRef}
          className="task-comment-input"
          rows={1}
          value={text}
          placeholder={count > 0 ? "Reply…" : "Add a comment…"}
          aria-label="Add a comment"
          onChange={(e) => setDraft(e.target.value)}
          onKeyDown={(e) => {
            if (e.key === "Enter" && !e.shiftKey && !e.nativeEvent.isComposing) {
              e.preventDefault();
              add();
            } else if (e.key === "Escape" && text) {
              // With something typed, Escape only leaves the box (the draft stays); empty, it closes the task.
              e.preventDefault();
              e.stopPropagation();
              e.currentTarget.blur();
            }
          }}
        />
        <button type="button" className="task-comment-send" onClick={add} disabled={busy || !text.trim()} aria-label="Add comment" title="Add (Enter)">
          <ArrowUp size={14} aria-hidden="true" />
        </button>
      </div>
      {error && <p className="task-comment-error" role="alert">{error}</p>}
    </section>
  );
}
