import React, { useCallback, useEffect, useRef, useState } from "react";
import { Check, Copy, Download, Maximize2 } from "lucide-react";
import FullscreenFrame from "./FullscreenFrame";

// The full-screen viewer itself (dialog, two-row header, toolbar slot) is FullscreenFrame, shared with the
// Artifacts viewer. Tables keep importing the slot from here.
export { TableToolbarSlot } from "./FullscreenFrame";

interface TableFrameProps {
  title?: string;
  children: React.ReactNode;
  fullscreenContent?: React.ReactNode;
  onCopy?: () => void | Promise<void>;
  onDownload?: () => void;
  copyLabel?: string;
  downloadLabel?: string;
  initialFullscreen?: boolean;
  fullscreenOnly?: boolean;
  onFullscreenClose?: () => void;
  /** One more action after Download, beside the table only (a reply's "Pin to board"). */
  extraAction?: React.ReactNode;
}

export default function TableFrame({
  title,
  children,
  fullscreenContent,
  onCopy,
  onDownload,
  copyLabel = "Copy table",
  downloadLabel = "Download table",
  initialFullscreen = false,
  fullscreenOnly = false,
  onFullscreenClose,
  extraAction,
}: TableFrameProps) {
  const [fullscreen, setFullscreen] = useState(initialFullscreen);
  const [copied, setCopied] = useState(false);
  const copiedTimerRef = useRef<number>();

  const closeFullscreen = useCallback(() => {
    setFullscreen(false);
    onFullscreenClose?.();
  }, [onFullscreenClose]);

  useEffect(() => () => {
    if (copiedTimerRef.current) window.clearTimeout(copiedTimerRef.current);
  }, []);

  async function copy() {
    if (!onCopy) return;
    await onCopy();
    setCopied(true);
    if (copiedTimerRef.current) window.clearTimeout(copiedTimerRef.current);
    copiedTimerRef.current = window.setTimeout(() => setCopied(false), 1400);
  }

  const actions = (inFullscreen = false) => (
    <div className={`table-frame-actions${inFullscreen ? " table-frame-actions--fullscreen" : ""}`}>
      {!inFullscreen && (
        <button
          type="button"
          className="table-frame-action"
          onClick={() => setFullscreen(true)}
          title="View full screen"
          aria-label="View table full screen"
        >
          <Maximize2 size={15} />
        </button>
      )}
      {onCopy && (
        <button
          type="button"
          className="table-frame-action"
          onClick={() => void copy()}
          title={copyLabel}
          aria-label={copyLabel}
        >
          {copied ? <Check size={15} /> : <Copy size={15} />}
        </button>
      )}
      {onDownload && (
        <button
          type="button"
          className="table-frame-action"
          onClick={onDownload}
          title={downloadLabel}
          aria-label={downloadLabel}
        >
          <Download size={15} />
        </button>
      )}
      {!inFullscreen && extraAction}
    </div>
  );

  return (
    <>
      {!fullscreenOnly && (
        <div className="table-frame">
          {children}
          {actions()}
        </div>
      )}
      {fullscreen && (
        <FullscreenFrame
          title={title}
          label={title ? `${title} table viewer` : "Table viewer"}
          actions={actions(true)}
          closeLabel="Close full-screen table"
          onClose={closeFullscreen}
        >
          {fullscreenContent ?? children}
        </FullscreenFrame>
      )}
    </>
  );
}
