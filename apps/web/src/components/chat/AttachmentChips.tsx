import React, { useEffect, useId, useRef, useState } from "react";
import { BookOpen, FileText, Files, Kanban, LoaderCircle, ScanText, StickyNote, TextQuote, TriangleAlert, Wrench, X } from "lucide-react";
import { useKeepInView } from "../../utils/keepInView";
import {
  FAN_CARD,
  attachmentUrl,
  fanLayout,
  formatBytes,
  stackLabel,
  stackUnits,
  type FileGroup,
  quoteSnippet,
  quoteTitle,
  refKey,
  type AttachmentRef,
  type ContextRef,
  type PendingAttachment,
  type QuoteContextRef,
} from "../../utils/attachments";

type Item =
  | { kind: "pending"; item: PendingAttachment }
  | { kind: "sent"; item: AttachmentRef };

function detail(ref: AttachmentRef | undefined, size: number): string {
  if (ref?.kind === "pdf") return `PDF${ref.pages ? ` · ${ref.pages} page${ref.pages === 1 ? "" : "s"}` : ""} · ${formatBytes(size)}`;
  return formatBytes(size);
}

/**
 * One context item on a message, as a slim one-line pill (the user preferred the quote's pill to the old two-line
 * cards, for every kind): a small icon, the name, an optional muted detail, and × on the right in the composer.
 * `href` makes it a link (a sent file opens in a new tab).
 *
 * `pop` is a card shown above the pill (below it on a sent message): the quote's whole excerpt, an image at a
 * readable size. It shows while the mouse is over the chip or the pill has keyboard focus, and a click or tap
 * (or Enter) pins it open until a click elsewhere or Escape, which is how it opens on a phone. Kept on screen.
 */
function ContextPill({
  icon,
  label,
  detail,
  ariaLabel,
  title,
  href,
  code,
  error,
  onRemove,
  pop,
  popRole = "dialog",
  className = "",
}: {
  icon: React.ReactNode;
  label: React.ReactNode;
  detail?: string;
  ariaLabel: string;
  title?: string;
  href?: string;
  /** The name is code (a tool's name): set in the fixed-width face. */
  code?: boolean;
  error?: boolean;
  onRemove?: () => void;
  pop?: React.ReactNode;
  /** `tooltip` when the card only says more (a quote), `dialog` when it holds something to use (an image's link). */
  popRole?: "tooltip" | "dialog";
  className?: string;
}) {
  const popId = useId();
  const chipRef = useRef<HTMLLIElement>(null);
  const popRef = useRef<HTMLSpanElement>(null);
  const [pinned, setPinned] = useState(false);
  const [hovered, setHovered] = useState(false);
  const [focused, setFocused] = useState(false);
  const shown = Boolean(pop) && (pinned || hovered || focused);
  useKeepInView(popRef, shown);
  useEffect(() => {
    if (!pinned) return;
    const away = (e: PointerEvent) => {
      if (!chipRef.current?.contains(e.target as Node)) setPinned(false);
    };
    const key = (e: KeyboardEvent) => {
      if (e.key === "Escape") setPinned(false);
    };
    document.addEventListener("pointerdown", away);
    document.addEventListener("keydown", key);
    return () => {
      document.removeEventListener("pointerdown", away);
      document.removeEventListener("keydown", key);
    };
  }, [pinned]);

  const inner = (
    <>
      <span className="context-pill-icon" aria-hidden="true">{icon}</span>
      <span className={`context-pill-label${code ? " is-code" : ""}`}>{label}</span>
      {detail && <span className="context-pill-detail">{detail}</span>}
    </>
  );
  const popProps = pop
    ? {
        tabIndex: 0,
        role: "button",
        "aria-expanded": shown,
        ...(popRole === "tooltip" ? { "aria-describedby": popId } : { "aria-controls": popId }),
        onClick: () => setPinned((p) => !p),
        onKeyDown: (e: React.KeyboardEvent) => {
          if (e.key === "Enter" || e.key === " ") {
            e.preventDefault();
            setPinned((p) => !p);
          } else if (e.key === "Escape" && shown) {
            // Closes the card without leaving the pill, and without the composer or a dialog taking the key too.
            e.stopPropagation();
            setPinned(false);
            setFocused(false);
          }
        },
        onFocus: (e: React.FocusEvent<HTMLElement>) => setFocused(e.currentTarget.matches(":focus-visible")),
        onBlur: () => setFocused(false),
      }
    : { tabIndex: 0 };
  return (
    <li
      ref={chipRef}
      className={`attachment-chip is-pill${error ? " is-error" : ""}${shown ? " is-shown" : ""}${pinned ? " is-pinned" : ""}${className ? ` ${className}` : ""}`}
      onPointerEnter={(e) => e.pointerType === "mouse" && setHovered(true)}
      onPointerLeave={(e) => e.pointerType === "mouse" && setHovered(false)}
    >
      <span className="context-pill" title={pop ? undefined : title}>
        {href && !pop ? (
          <a className="context-pill-main" href={href} target="_blank" rel="noreferrer" aria-label={ariaLabel}>
            {inner}
          </a>
        ) : (
          <span className="context-pill-main" aria-label={ariaLabel} {...popProps}>
            {inner}
          </span>
        )}
        {onRemove && (
          <button type="button" className="context-pill-remove" onClick={onRemove} aria-label={`Remove ${ariaLabel}`} title="Remove">
            <X size={12} />
          </button>
        )}
      </span>
      {pop && (
        <span ref={popRef} id={popId} role={popRole} aria-label={popRole === "dialog" ? ariaLabel : undefined} className="attachment-pop">
          {pop}
        </span>
      )}
    </li>
  );
}

/**
 * A quote (text selected somewhere and added to the chat): "fingerprint.js · L12–18" ("· old" for an old-side diff
 * quote), or the source ("Rye's reply") and the excerpt's first words. Hovering or focusing it shows the whole
 * excerpt in a card (mono for code), headed "fingerprint.js · lines 12–18 · new".
 */
function QuoteChip({ quote, onRemove }: { quote: QuoteContextRef; onRemove?: () => void }) {
  const { source } = quote;
  const lines = source.lines;
  const label = lines ? `${quoteTitle(quote)}${source.side === "old" ? " · old" : ""}` : source.label;
  const snippet = lines ? "" : quoteSnippet(quote.text, 24);
  const name = snippet ? `${label}: ${snippet}` : label;
  const code = source.kind === "diff" || Boolean(source.path);
  const head = [
    source.path ?? source.label,
    lines ? (lines.start === lines.end ? `line ${lines.start}` : `lines ${lines.start}–${lines.end}`) : "",
    source.side ?? "",
  ].filter(Boolean).join(" · ");
  return (
    <ContextPill
      className="is-quote"
      icon={<TextQuote size={14} />}
      label={label}
      detail={snippet}
      ariaLabel={`Quote: ${name}`}
      onRemove={onRemove}
      popRole="tooltip"
      pop={
        <>
          <span className="attachment-pop-head">{head}</span>
          <span className={`attachment-pop-text${code ? " is-code" : ""}`}>{quote.text}</span>
        </>
      }
    />
  );
}

/** A file as the chips draw it, whether it is still in the composer or already sent. */
interface FileView {
  key: string;
  name: string;
  size: number;
  /** What it stacks with: images, PDFs, or other files. */
  group: FileGroup;
  src?: string;
  href?: string;
  isImage: boolean;
  status: PendingAttachment["status"];
  error?: string;
  fileDetail: string;
  remove?: () => void;
  statusIcon: React.ReactNode;
}

function fileView(entry: Item, onRemove?: (key: string) => void): FileView {
  const ref = entry.kind === "sent" ? entry.item : entry.item.ref;
  const name = entry.item.name;
  const size = entry.item.size;
  const status = entry.kind === "pending" ? entry.item.status : "ready";
  const isImage = ref ? ref.kind === "image" : Boolean(entry.kind === "pending" && entry.item.previewUrl);
  const preview = entry.kind === "pending" ? entry.item.previewUrl : undefined;
  const error = entry.kind === "pending" ? entry.item.error : undefined;
  return {
    key: entry.kind === "pending" ? entry.item.key : entry.item.id,
    name,
    size,
    // By the name as well as the stored kind, so a file doesn't change stacks when its upload finishes.
    group: isImage ? "image" : ref?.kind === "pdf" || /\.pdf$/i.test(name) ? "pdf" : "file",
    src: preview ?? (ref ? attachmentUrl(ref.id) : undefined),
    href: ref && status === "ready" ? attachmentUrl(ref.id) : undefined,
    isImage,
    status,
    error,
    fileDetail: error ?? (status === "uploading" ? "Uploading…" : detail(ref, size)),
    remove: onRemove && entry.kind === "pending" ? () => onRemove(entry.item.key) : undefined,
    statusIcon: status === "uploading" ? <LoaderCircle size={14} className="spin" /> : status === "error" ? <TriangleAlert size={14} /> : null,
  };
}

const fileUnits = (files: FileView[]) => stackUnits(files);

/**
 * Several files of one kind as one pill ("4 images", "3 PDFs"): a few of the pictures overlapping in the icon's
 * place (a file icon for documents), the total size, and × to take them all off in the composer. Hovering it (or
 * focusing, or a click or tap, as for any pill) fans them out above it like a hand of photos or cards: each opens
 * its file once uploaded, lifts when pointed at, and has its own × in the composer.
 */
function FileStack({ files, onRemoveAll }: { files: FileView[]; onRemoveAll?: () => void }) {
  const label = stackLabel(files[0].group, files.length);
  const uploading = files.filter((f) => f.status === "uploading").length;
  const failed = files.filter((f) => f.status === "error").length;
  const stackDetail = failed ? `${failed} failed` : uploading ? `Uploading ${uploading}…` : formatBytes(files.reduce((sum, f) => sum + f.size, 0));
  const thumbs = files.filter((f) => f.isImage && f.src).slice(0, 3);
  const room = Math.min(560, (typeof window === "undefined" ? 560 : window.innerWidth) - 32);
  const fan = fanLayout(files.length, room);
  return (
    <ContextPill
      className="is-stack"
      icon={
        uploading ? (
          <LoaderCircle size={14} className="spin" />
        ) : thumbs.length > 0 ? (
          <span className="context-pill-stack">
            {thumbs.map((f) => <img key={f.key} src={f.src} alt="" loading="lazy" />)}
          </span>
        ) : (
          <Files size={14} />
        )
      }
      label={label}
      detail={stackDetail}
      ariaLabel={label}
      error={failed > 0}
      onRemove={onRemoveAll}
      pop={
        <span className="attachment-fan" style={{ width: fan.width, height: fan.height }}>
          {files.map((f, i) => {
            const { x, y, r } = fan.cards[i];
            const face =
              f.isImage && f.src ? (
                <>
                  <img className="attachment-fan-image" src={f.src} alt={f.name} loading="lazy" />
                  <span className="attachment-pop-caption">{f.name}</span>
                </>
              ) : (
                <>
                  <span className="attachment-fan-icon" aria-hidden="true">{f.statusIcon ?? <FileText size={20} />}</span>
                  <span className="attachment-fan-name">{f.name}</span>
                  <span className="attachment-fan-detail">{f.fileDetail}</span>
                </>
              );
            return (
              <span
                key={f.key}
                className={`attachment-fan-card${f.isImage && f.src ? " is-image" : ""}${f.status === "error" ? " is-error" : ""}`}
                title={f.error ?? f.name}
                style={
                  {
                    "--fan-x": `${x}px`,
                    "--fan-y": `${y}px`,
                    "--fan-r": `${r}deg`,
                    "--stack-x": `${(fan.width - FAN_CARD) / 2}px`,
                    "--fan-i": i,
                    zIndex: i + 1,
                  } as React.CSSProperties
                }
              >
                {f.href ? (
                  <a className="attachment-fan-face" href={f.href} target="_blank" rel="noreferrer" aria-label={`Open ${f.name}`}>
                    {face}
                  </a>
                ) : (
                  <span className="attachment-fan-face">{face}</span>
                )}
                {f.isImage && f.src && f.statusIcon && <span className="attachment-fan-status">{f.statusIcon}</span>}
                {f.remove && (
                  <button type="button" className="attachment-fan-remove" onClick={f.remove} aria-label={`Remove ${f.name}`} title="Remove">
                    <X size={12} />
                  </button>
                )}
              </span>
            );
          })}
        </span>
      }
    />
  );
}

/** An SOP, tool, task or quote as the chips draw it. */
interface RefView {
  key: string;
  ref: ContextRef;
  group: ContextRef["type"];
  icon: React.ReactNode;
  label: React.ReactNode;
  /** A quote's first words, so two quotes from the same place can be told apart in a stack. */
  detail?: string;
  ariaLabel: string;
  title: string;
  code?: boolean;
  remove?: () => void;
}

function refView(ref: ContextRef, onRemoveRef?: (key: string) => void): RefView {
  const key = refKey(ref);
  const remove = onRemoveRef ? () => onRemoveRef(key) : undefined;
  const base = { key, ref, group: ref.type, remove };
  if (ref.type === "quote") {
    const label = ref.source.lines ? quoteTitle(ref) : ref.source.label;
    const snippet = quoteSnippet(ref.text, 40);
    return { ...base, icon: <TextQuote size={14} />, label, detail: snippet, ariaLabel: `Quote: ${label}: ${snippet}`, title: `${label}: ${snippet}` };
  }
  if (ref.type === "task") {
    // A task is named by its number, as it is everywhere: "T-12 Call the bank".
    return {
      ...base,
      icon: <Kanban size={14} />,
      label: <><span className="attachment-task-number">T-{ref.number}</span> {ref.title}</>,
      ariaLabel: `Task T-${ref.number} ${ref.title}`,
      title: `Task T-${ref.number}: ${ref.title}`,
    };
  }
  if (ref.type === "sop") return { ...base, icon: <BookOpen size={14} />, label: ref.title, ariaLabel: `SOP: ${ref.title}`, title: `SOP to follow: ${ref.title}` };
  if (ref.type === "board_card") {
    // A card selected on the board: "c7 EU churn doubled".
    return {
      ...base,
      icon: <StickyNote size={14} />,
      label: <><span className="attachment-task-number">c{ref.card}</span> {ref.title}</>,
      ariaLabel: `Board card c${ref.card} ${ref.title}`,
      title: `Card c${ref.card}: ${ref.title}`,
    };
  }
  if (ref.type === "bite") {
    // A value asked about from a bite's card: the value in the code face, then what it is.
    return { ...base, icon: <ScanText size={14} />, label: ref.value, detail: ref.name, code: true, ariaLabel: `${ref.name}: ${ref.value}`, title: `Asking about ${ref.value} (${ref.name})` };
  }
  return { ...base, icon: <Wrench size={14} />, label: ref.name, code: true, ariaLabel: `Tool: ${ref.name}`, title: `Tool to use: ${ref.name}` };
}

/**
 * Several references of one kind as one pill ("2 SOPs", "3 quotes"): the kind's icon, the count, and × to take them
 * all off in the composer. Its card lists them, one row each with its own ×: words read better as a list than as a
 * fan of cards, which is for pictures and files.
 */
function RefStack({ refs, onRemoveAll }: { refs: RefView[]; onRemoveAll?: () => void }) {
  const label = stackLabel(refs[0].group, refs.length);
  return (
    <ContextPill
      className="is-stack is-ref-stack"
      icon={refs[0].icon}
      label={label}
      ariaLabel={label}
      onRemove={onRemoveAll}
      pop={
        <span className="attachment-stack-list">
          {refs.map((r) => (
            <span key={r.key} className="attachment-stack-row" title={r.title}>
              <span className="attachment-stack-row-icon" aria-hidden="true">{r.icon}</span>
              <span className={`attachment-stack-row-label${r.code ? " is-code" : ""}`}>
                {r.label}
                {r.detail && <span className="attachment-stack-row-detail"> {r.detail}</span>}
              </span>
              {r.remove && (
                <button type="button" className="attachment-stack-row-remove" onClick={r.remove} aria-label={`Remove ${r.ariaLabel}`} title="Remove">
                  <X size={12} />
                </button>
              )}
            </span>
          ))}
        </span>
      }
    />
  );
}

/**
 * What a message is pointed at: in the composer (with upload state and × to remove) or on a sent message (a file
 * opens in a new tab). SOPs, tools, tasks, quotes and files are pills; images show as thumbnails.
 */
export default function AttachmentChips({
  pending,
  sent,
  onRemove,
  refs,
  onRemoveRef,
  className = "",
}: {
  pending?: PendingAttachment[];
  sent?: AttachmentRef[];
  onRemove?: (key: string) => void;
  /** SOPs, tools, tasks and quotes the message is pointed at. */
  refs?: ContextRef[];
  onRemoveRef?: (key: string) => void;
  className?: string;
}) {
  const items: Item[] = [
    ...(pending ?? []).map((item) => ({ kind: "pending" as const, item })),
    ...(sent ?? []).map((item) => ({ kind: "sent" as const, item })),
  ];
  if (items.length === 0 && !refs?.length) return null;

  const refViews = (refs ?? []).map((ref) => refView(ref, onRemoveRef));
  return (
    <ul className={`attachment-chips ${className}`} aria-label="Attached to this message">
      {stackUnits(refViews).map((unit) => {
        if (Array.isArray(unit)) {
          return <RefStack key={`stack-${unit[0].group}`} refs={unit} onRemoveAll={onRemoveRef ? () => unit.forEach((r) => r.remove?.()) : undefined} />;
        }
        const { key, ref, remove } = unit;
        if (ref.type === "quote") return <QuoteChip key={key} quote={ref} onRemove={remove} />;
        return <ContextPill key={key} icon={unit.icon} label={unit.label} code={unit.code} ariaLabel={unit.ariaLabel} title={unit.title} onRemove={remove} />;
      })}
      {fileUnits(items.map((entry) => fileView(entry, onRemove))).map((unit) => {
        if (Array.isArray(unit)) return <FileStack key={`stack-${unit[0].group}`} files={unit} onRemoveAll={onRemove ? () => unit.forEach((f) => f.remove?.()) : undefined} />;
        const { key, name, src, href, isImage, status, error, fileDetail, remove, statusIcon } = unit;

        if (!(isImage && src)) {
          return (
            <ContextPill
              key={key}
              icon={statusIcon ?? <FileText size={14} />}
              label={name}
              detail={fileDetail}
              ariaLabel={href ? `Open ${name}` : name}
              title={error ?? name}
              href={href}
              error={status === "error"}
              onRemove={remove}
            />
          );
        }

        // An image: its own picture, small, in the icon's place, and at a readable size in the card (which opens
        // the file itself once it is uploaded), with its name and size in a see-through pill along its foot.
        const big = (
          <span className="attachment-pop-figure">
            <img className="attachment-pop-image" src={src} alt={name} />
            <span className="attachment-pop-caption">{name} · {fileDetail}</span>
          </span>
        );
        return (
          <ContextPill
            key={key}
            className="is-image"
            icon={statusIcon ?? <img className="context-pill-thumb" src={src} alt="" loading="lazy" />}
            label={name}
            detail={fileDetail}
            ariaLabel={`Image ${name}`}
            error={status === "error"}
            onRemove={remove}
            pop={
              <>
                {href ? (
                  <a className="attachment-pop-image-link" href={href} target="_blank" rel="noreferrer" aria-label={`Open ${name} in a new tab`}>
                    {big}
                  </a>
                ) : (
                  big
                )}
              </>
            }
          />
        );
      })}
    </ul>
  );
}
