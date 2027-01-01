import { useEffect, useRef, useState } from "react";
import {
  MARK_BOX,
  MARK_ORANGE,
  MARK_PATHS,
  REDUCED_MOTION_FADE_MS,
  REDUCED_MOTION_HOLD_MS,
  SPLASH_TIMING,
  buildCells,
  drawSplashFrame,
  layoutFor,
  type SplashContext,
} from "../model/particleMark";
import "./BootSplash.css";

const LEAVE_MS = 180;

/** The solid Antigma mark, inlined. */
export function AntigmaMark({ fill = MARK_ORANGE }: { fill?: string }) {
  return (
    <svg
      viewBox={`0 0 ${MARK_BOX.w} ${MARK_BOX.h}`}
      role="img"
      aria-label="Antigma"
      fill={fill}
    >
      {MARK_PATHS.map((d, i) => (
        <path key={i} d={d} />
      ))}
    </svg>
  );
}

function prefersReducedMotion(): boolean {
  try {
    return window.matchMedia("(prefers-reduced-motion: reduce)").matches;
  } catch {
    return false;
  }
}

/**
 * First-launch particle splash. About 2.4 s; a click, any key or Escape skips.
 * Reduced motion shows the static mark with a 300 ms fade. Calls `onDone` once
 * the splash has faded out.
 */
export function BootSplash({ onDone }: { onDone: () => void }) {
  const [reduced] = useState(prefersReducedMotion);
  const [leaving, setLeaving] = useState(false);
  const canvasRef = useRef<HTMLCanvasElement>(null);
  const finished = useRef(false);
  const onDoneRef = useRef(onDone);
  onDoneRef.current = onDone;

  const finish = useRef(() => {});
  finish.current = () => {
    if (finished.current) return;
    finished.current = true;
    setLeaving(true);
    window.setTimeout(() => onDoneRef.current(), LEAVE_MS);
  };

  useEffect(() => {
    const skip = () => finish.current();
    window.addEventListener("keydown", skip);
    window.addEventListener("pointerdown", skip);
    return () => {
      window.removeEventListener("keydown", skip);
      window.removeEventListener("pointerdown", skip);
    };
  }, []);

  useEffect(() => {
    if (!reduced) return;
    const timer = window.setTimeout(
      () => finish.current(),
      REDUCED_MOTION_FADE_MS + REDUCED_MOTION_HOLD_MS,
    );
    return () => window.clearTimeout(timer);
  }, [reduced]);

  useEffect(() => {
    if (reduced) return;
    const canvas = canvasRef.current;
    const ctx = canvas?.getContext("2d");
    if (!canvas || !ctx) {
      finish.current();
      return;
    }
    const solid = MARK_PATHS.map((d) => new Path2D(d));
    let layout = layoutFor(1, 1);
    let cells = buildCells(layout);
    const resize = () => {
      const w = window.innerWidth;
      const h = window.innerHeight;
      const dpr = window.devicePixelRatio || 1;
      canvas.width = Math.round(w * dpr);
      canvas.height = Math.round(h * dpr);
      ctx.setTransform(dpr, 0, 0, dpr, 0, 0);
      layout = layoutFor(w, h);
      cells = buildCells(layout);
    };
    resize();
    window.addEventListener("resize", resize);

    let raf = 0;
    let start: number | null = null;
    const tick = (now: number) => {
      start ??= now;
      const t = Math.min((now - start) / 1000, SPLASH_TIMING.total);
      drawSplashFrame(ctx as unknown as SplashContext, cells, layout, t, solid);
      if (t >= SPLASH_TIMING.total) finish.current();
      else raf = requestAnimationFrame(tick);
    };
    raf = requestAnimationFrame(tick);
    return () => {
      cancelAnimationFrame(raf);
      window.removeEventListener("resize", resize);
    };
  }, [reduced]);

  return (
    <div
      className="ante-boot-splash"
      data-leaving={leaving}
      role="presentation"
      aria-label="Ante is starting"
    >
      {reduced ? (
        <div className="ante-boot-splash__static">
          <AntigmaMark />
        </div>
      ) : (
        <canvas ref={canvasRef} className="ante-boot-splash__canvas" aria-hidden="true" />
      )}
    </div>
  );
}
