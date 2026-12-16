import React, { useEffect, useRef } from "react";

const BAR = 2;
const GAP = 2;
/** Speech sits well below full scale, so loudness is boosted and curved to use the height. */
const scale = (level: number) => Math.min(1, Math.sqrt(level * 9));
/** At most 30 frames a second; under reduced motion a few a second, without easing. */
const FRAME_MS = 1000 / 30;
const CALM_FRAME_MS = 250;

interface Props {
  /** Recent loudness values (0–1), newest last; read every frame. */
  levels: () => number[];
  /** Re-reads the colour (the element's CSS `color`, a token) when it changes, e.g. with a state class. */
  tone?: string;
  className?: string;
}

/**
 * Live waveform: one bar per recent slice of audio, newest on the right, easing toward each new value. The bars fill
 * the element's CSS box (the composer's dictation: 110 × 24; voice mode's bar: its own fixed box) in its `color`.
 */
export default function DictationWave({ levels, tone, className }: Props) {
  const canvasRef = useRef<HTMLCanvasElement>(null);
  const levelsRef = useRef(levels);
  levelsRef.current = levels;
  const shownRef = useRef<number[]>([]);

  useEffect(() => {
    const canvas = canvasRef.current;
    const ctx = canvas?.getContext("2d");
    if (!canvas || !ctx) return;
    const calm = window.matchMedia("(prefers-reduced-motion: reduce)").matches;
    let width = 0;
    let height = 0;
    let bars = 0;
    const resize = () => {
      const box = canvas.getBoundingClientRect();
      const ratio = window.devicePixelRatio || 1;
      width = Math.max(1, Math.round(box.width));
      height = Math.max(1, Math.round(box.height));
      canvas.width = width * ratio;
      canvas.height = height * ratio;
      ctx.setTransform(ratio, 0, 0, ratio, 0, 0);
      bars = Math.max(1, Math.floor((width + GAP) / (BAR + GAP)));
      // Bars ease toward their target so the wave moves smoothly between audio buffers (kept across a tone change).
      if (shownRef.current.length !== bars) shownRef.current = new Array<number>(bars).fill(0);
    };
    resize();
    const sizes = new ResizeObserver(resize);
    sizes.observe(canvas);
    const color = getComputedStyle(canvas).color;
    let frame = 0;
    let last = 0;

    const draw = (now: number) => {
      frame = window.requestAnimationFrame(draw);
      if (now - last < (calm ? CALM_FRAME_MS : FRAME_MS)) return;
      last = now;
      const recent = levelsRef.current();
      const shown = shownRef.current;
      ctx.clearRect(0, 0, width, height);
      ctx.fillStyle = color;
      // Right-aligned, so the newest bar is always at the right edge.
      const left = width - (bars * (BAR + GAP) - GAP);
      for (let i = 0; i < bars; i++) {
        const target = scale(recent[recent.length - bars + i] ?? 0);
        shown[i] = calm ? target : shown[i] + (target - shown[i]) * 0.35;
        const h = Math.max(2, shown[i] * height);
        ctx.beginPath();
        ctx.roundRect(left + i * (BAR + GAP), (height - h) / 2, BAR, h, 1);
        ctx.fill();
      }
    };
    frame = window.requestAnimationFrame(draw);
    return () => {
      window.cancelAnimationFrame(frame);
      sizes.disconnect();
    };
  }, [tone]);

  return <canvas ref={canvasRef} className={className ? `dictation-wave ${className}` : "dictation-wave"} aria-hidden="true" />;
}
