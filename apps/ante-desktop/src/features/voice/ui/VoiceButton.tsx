import { useEffect, useState } from "react";
import { recordButtonRects } from "@ante/identity";
import { spriteState, voiceLabel, type VoiceModel } from "../model/voiceMachine";
import { shortcutLabel } from "../model/shortcut";

const FRAMES = { idle: 1, permission: 1, listening: 2, processing: 4, error: 6 } as const;
const FRAME_MS = { idle: 0, permission: 0, listening: 300, processing: 200, error: 160 } as const;

/** Frame counter for the sprite. Reduce Motion holds frame 0: no pulse, no dots stepping, no shake. */
export function useSpriteFrame(sprite: keyof typeof FRAMES, reducedMotion: boolean): number {
  const [frame, setFrame] = useState(0);
  useEffect(() => {
    setFrame(0);
    if (reducedMotion || FRAME_MS[sprite] === 0) return;
    const id = setInterval(() => {
      setFrame((f) => {
        // The error shake plays three cycles, then holds still.
        if (sprite === "error" && f >= FRAMES.error) return f;
        return f + 1;
      });
    }, FRAME_MS[sprite]);
    return () => clearInterval(id);
  }, [sprite, reducedMotion]);
  return sprite === "listening" || sprite === "processing" ? frame % FRAMES[sprite] : frame;
}

export function VoiceButton({
  model,
  reducedMotion,
  shortcut,
  onToggle,
  onDown,
  onUp,
  className = "",
}: {
  model: VoiceModel;
  reducedMotion: boolean;
  shortcut: string;
  onToggle: () => void;
  onDown: () => void;
  onUp: () => void;
  className?: string;
}) {
  const sprite = spriteState(model.state);
  const frame = useSpriteFrame(sprite, reducedMotion);
  const label = voiceLabel(model);
  const unavailable = model.state === "unavailable";
  const preparing = model.state === "preparing";
  const rects = recordButtonRects(preparing ? "processing" : sprite, { frame: preparing ? frame % 3 : frame });
  const title =
    model.state === "idle" ? `${label} (tap, or hold ${shortcutLabel(shortcut)} to talk)` : label;
  return (
    <button
      type="button"
      data-voice-state={model.state}
      aria-label={label}
      aria-pressed={model.state === "listening"}
      aria-disabled={unavailable || undefined}
      title={title}
      disabled={unavailable}
      // Keep the caret in the field: the words are inserted where it is.
      onMouseDown={(e) => e.preventDefault()}
      onPointerDown={(e) => {
        if (e.button === 0 && e.pointerType !== "touch") onDown();
      }}
      onPointerUp={onUp}
      onPointerCancel={onUp}
      onClick={(e) => {
        // Pointer clicks were handled on pointer down; detail 0 is keyboard activation (Space or Enter).
        if (e.detail === 0) onToggle();
      }}
      className={`grid size-7 shrink-0 place-items-center rounded-md transition-opacity hover:bg-content/8 focus-visible:outline-none focus-visible:ring-1 focus-visible:ring-accent ${
        unavailable ? "opacity-40" : ""
      } ${className}`}
    >
      <svg aria-hidden viewBox="0 0 16 16" overflow="visible" shapeRendering="crispEdges" className="size-6">
        {rects.map(({ x, y, w, h, fill }, i) => (
          <rect key={i} x={x} y={y} width={w} height={h} fill={fill} />
        ))}
      </svg>
    </button>
  );
}
