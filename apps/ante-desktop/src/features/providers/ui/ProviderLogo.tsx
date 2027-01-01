import ante from "../../../assets/providers/ante.svg";
import { PROVIDER_MARKS } from "../../../assets/providers/providerMarks";

// Split X with opposing chevrons, sized for the same 24px grid as the maker marks.
const ANTIX_MARK = "M2 3h6l6 9-6 9H2l6-9zm13 0h7l-6 8-3-4zm1 10 6 8h-7l-2-4z";

/**
 * The mark key for a provider id from either the Ante catalog
 * (`anthropic-subscription`, `openrouter-responses`, `zai`) or the model
 * registry (`anthropic`, `zhipu`). Null selects the custom Antix mark.
 */
export function providerMarkKey(id: string): string | null {
  const base = id
    .trim()
    .toLowerCase()
    .replace(/-(subscription|compatible|responses|anthropic)$/, "");
  if (base === "antix") return null;
  if (base === "zai" || base === "z-ai") return "zhipu";
  if (base === "gemini" || base === "google-vertex" || base === "vertex-gemini") return "google";
  if (base === "grok") return "xai";
  if (base === "qwen") return "alibaba";
  if (base === "moonshotai" || base === "kimi") return "moonshot";
  return base;
}

/**
 * A provider's logo at text size: its mark in the current text color, the
 * Ante flame for Ante itself, or the first letter of `name` in a soft square when no
 * mark is available.
 */
export function ProviderLogo({
  provider,
  name,
  className = "size-3.5",
}: {
  /** Catalog or registry provider id. */
  provider: string;
  /** Display name, for the lettered badge and the accessible label. */
  name: string;
  className?: string;
}) {
  const key = providerMarkKey(provider);
  if (key === "ante") {
    return (
      <img
        src={ante}
        alt=""
        draggable={false}
        data-provider-logo={provider}
        className={`block shrink-0 object-contain ${className}`}
      />
    );
  }
  const path = key === null ? ANTIX_MARK : PROVIDER_MARKS[key];
  return (
    <svg
      aria-hidden
      viewBox="0 0 24 24"
      data-provider-logo={provider}
      className={`block shrink-0 ${className}`}
    >
      {path ? (
        <path d={path} fill="currentColor" />
      ) : (
        <>
          <rect width="24" height="24" rx="6" fill="currentColor" opacity="0.16" />
          <text
            x="12"
            y="12.5"
            textAnchor="middle"
            dominantBaseline="central"
            fontSize="14"
            fontWeight="600"
            fill="currentColor"
          >
            {(name.trim()[0] ?? "?").toUpperCase()}
          </text>
        </>
      )}
    </svg>
  );
}
