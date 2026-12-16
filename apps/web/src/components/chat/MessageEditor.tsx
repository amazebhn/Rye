import { useState } from "react";
import MessageInput from "./MessageInput";
import {
  MAX_ATTACHMENTS,
  addAndUpload,
  readyRefs,
  refKey,
  sentAsPending,
  type AttachmentRef,
  type ContextRef,
  type PendingAttachment,
} from "../../utils/attachments";

/**
 * Editing a sent message: the chat's own composer (`MessageInput`, compact), not a bare text field, so the edit has
 * everything a new message has: its files and references as pills that can be removed, the + menu to add more,
 * paste and drop, the "/" menu, "#" for tasks, dictation. It starts from what the message was sent with and sends
 * what it holds (the user found the old field missing things, with no way to take a file off). Enter or the send
 * button sends; Escape or Cancel leaves it unchanged.
 */
export default function MessageEditor({
  text,
  files,
  refs,
  canSend,
  onSend,
  onCancel,
  chatId,
}: {
  /** The chat the message is in, left out of "/chat" and "[[". */
  chatId?: string;
  text: string;
  files: AttachmentRef[];
  refs: ContextRef[];
  canSend: boolean;
  onSend: (text: string, edited: { files: AttachmentRef[]; refs: ContextRef[] }) => void;
  onCancel: () => void;
}) {
  const [draft, setDraft] = useState(text);
  const [items, setItems] = useState<PendingAttachment[]>(() => sentAsPending(files));
  const [pointing, setPointing] = useState<ContextRef[]>(refs);

  const send = () => {
    if (!canSend || items.some((a) => a.status === "uploading")) return;
    const ready = readyRefs(items);
    if (!draft.trim() && ready.length === 0 && pointing.length === 0) return;
    onSend(draft, { files: ready, refs: pointing });
  };

  return (
    <div className="user-edit">
      <MessageInput
        variant="compact"
        input={draft}
        onInput={setDraft}
        onSend={send}
        onCancel={onCancel}
        loading={false}
        isViewingInflight={false}
        onStop={() => {}}
        hideModelPicker
        placeholder="Edit your message"
        attachments={items}
        onAddFiles={(picked) => addAndUpload(picked, MAX_ATTACHMENTS - items.length, (fn) => setItems((prev) => fn(prev)))}
        onRemoveAttachment={(key) =>
          setItems((prev) => {
            const gone = prev.find((a) => a.key === key);
            if (gone?.previewUrl) URL.revokeObjectURL(gone.previewUrl);
            return prev.filter((a) => a.key !== key);
          })
        }
        references={pointing}
        onAddReference={(ref) =>
          setPointing((prev) => (prev.some((r) => refKey(r) === refKey(ref)) || prev.length >= 10 ? prev : [...prev, ref]))
        }
        onRemoveReference={(key) => setPointing((prev) => prev.filter((r) => refKey(r) !== key))}
        slash={{}}
        chatId={chatId}
      />
      <div className="user-edit-actions">
        <button type="button" className="btn btn--sm btn--ghost" onClick={onCancel}>
          Cancel
        </button>
      </div>
    </div>
  );
}
