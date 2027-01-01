import ante from "../../../assets/providers/ante.svg";
import type { HarnessId } from "../model/session";

// Local pictograms, not vendor logos. Each has a distinct silhouette at 14px.
const glyphs: Record<Exclude<HarnessId, "ante">, string> = {
  claude: "M3 3H17V14H10L5 18V14H3Z M7 8H13",
  codex: "M6 5L1.5 10L6 15 M14 5L18.5 10L14 15 M12 3L8 17",
  cursor: "M3 2L17 10L11 11L9 17Z",
  grok: "M12 2L4 11H9L8 18L16 9H11Z",
  opencode: "M2 3H18V17H2Z M6 7L9 10L6 13 M12 13H14",
  pi: "M4 3H16 M8 3V9L3 17H17L12 9V3 M6 13H14",
  omp: "M2 5H18 M2 10H18 M2 15H18 M6 3V7 M14 8V12 M9 13V17",
  fx: "M3 15L7 5L12 15L17 5 M3 5H4 M16 15H17",
  hermes: "M2 5H18V16H2Z M2 5L10 11L18 5",
  antigravity: "M3 11L10 4L17 11 M3 17L10 10L17 17",
  devin: "M10 2L18 7V13L10 18L2 13V7Z M2 7L10 12L18 7 M10 12V18",
};

export function HarnessIcon({
  harness,
  className = "size-3.5",
}: {
  harness: HarnessId;
  className?: string;
}) {
  if (harness === "ante") {
    return (
      <img
        src={ante}
        alt=""
        draggable={false}
        className={`block object-contain ${className}`}
      />
    );
  }
  return (
    <svg
      aria-hidden
      className={`block ${className}`}
      viewBox="0 0 20 20"
      fill="none"
      stroke="currentColor"
      strokeWidth="2"
      strokeLinecap="round"
      strokeLinejoin="round"
    >
      <path d={glyphs[harness]} />
    </svg>
  );
}
