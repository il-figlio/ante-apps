import {
  ANTE_NEUTRAL_PATH,
  ANTE_VIEWBOX,
  ANTE_WALKING_PATH,
} from "../../../assets/sprites/anteSprite";

/**
 * Tailwind only sees literal class strings, so the orange is spelled out here;
 * SessionsEmpty.test.ts pins it to ANTE_ORANGE.
 */
export const MASCOT_HOVER_COLOR_CLASS = "group-hover:text-[#EA5518] group-focus-within:text-[#EA5518]";

// The existing mascot-rest / mascot-talk keyframes (styles/index.css), applied
// only while the empty state is hovered or focused.
const REST_ANIM =
  "group-hover:animate-[mascot-rest_var(--mascot-beat)_infinite] group-focus-within:animate-[mascot-rest_var(--mascot-beat)_infinite] motion-reduce:group-hover:animate-none motion-reduce:group-focus-within:animate-none";
const TALK_ANIM =
  "group-hover:animate-[mascot-talk_var(--mascot-beat)_infinite] group-focus-within:animate-[mascot-talk_var(--mascot-beat)_infinite] motion-reduce:group-hover:animate-none motion-reduce:group-focus-within:animate-none";

/** Empty state for a project that has no sessions yet. */
export function SessionsEmpty({ message }: { message: string }) {
  return (
    // `min-h-full` rather than `h-full` so a short window scrolls instead of
    // clipping the artwork.
    <div className="group flex min-h-full flex-col items-center justify-center gap-5 px-6 py-10 text-center">
      <p className="text-[13px] leading-relaxed text-content/45">{message}</p>
      <svg
        aria-hidden
        viewBox={`0 0 ${ANTE_VIEWBOX.width} ${ANTE_VIEWBOX.height}`}
        shapeRendering="crispEdges"
        className={`w-24 text-content/30 transition-colors duration-150 ${MASCOT_HOVER_COLOR_CLASS} [--mascot-beat:620ms]`}
        fill="currentColor"
        fillRule="evenodd"
      >
        <path className={REST_ANIM} d={ANTE_NEUTRAL_PATH} />
        <path
          className={`opacity-0 motion-reduce:hidden ${TALK_ANIM}`}
          d={ANTE_WALKING_PATH}
        />
      </svg>
    </div>
  );
}
