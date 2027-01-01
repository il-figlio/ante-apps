import { useEffect, useState } from "react";
import { defaultIdentity } from "@ante/identity";
import { useIdentityFrame } from "../../antes/hooks/useAnteIdentity";
import { ANTE_LOOKS_CHANGE_EVENT, lookFor } from "../../antes/model/anteLooks";
import { IdentitySvg } from "../../antes/ui/AnteAvatar";
import {
  currentProjectIconColors,
  subscribeProjectIconColors,
} from "../../settings/model/appearance";
import { projectIconColor } from "../model/projectMascots";

type Props = {
  /** Seeds the Ante's variation (eyes, glasses, blush), so each project keeps its own. */
  project: string;
  /** Project color; omit for the brand orange. */
  color?: string;
  className?: string;
  /** Plays the working loop while a turn is in flight. */
  active?: boolean;
};

const FALLBACK_ACCENT = "#EA5518";

/** The theme accent as a concrete color: sprite fills are drawn, so they cannot use a CSS variable. */
function themeAccent(): string {
  if (typeof document === "undefined" || !document.body) return FALLBACK_ACCENT;
  const probe = document.createElement("span");
  probe.style.color = "var(--user-accent-color, var(--color-accent))";
  document.body.append(probe);
  const rgb = getComputedStyle(probe).color.match(/\d+(\.\d+)?/g);
  probe.remove();
  if (!rgb || rgb.length < 3) return FALLBACK_ACCENT;
  return `#${rgb
    .slice(0, 3)
    .map((v) => Math.round(Number(v)).toString(16).padStart(2, "0"))
    .join("")}`;
}

/** Redraws when the Project icons choice, the theme or the Ante looks change. */
function useIconColorsVersion() {
  const [, setVersion] = useState(0);
  useEffect(() => {
    const bump = () => setVersion((v) => v + 1);
    const off = subscribeProjectIconColors(bump);
    window.addEventListener(ANTE_LOOKS_CHANGE_EVENT, bump);
    return () => {
      off();
      window.removeEventListener(ANTE_LOOKS_CHANGE_EVENT, bump);
    };
  }, []);
}

/**
 * A project's or tab group's Ante in place of its color dot: the brand Ante
 * with the variation the Ante looks setting deals it, tinted per Settings >
 * Appearance > Project icons. It stands still at rest and plays the working
 * loop while the project has a turn in flight.
 */
export function ProjectMascot({
  project,
  color,
  className = "size-3 shrink-0",
  active = false,
}: Props) {
  useIconColorsVersion();
  const mode = currentProjectIconColors();
  const own = defaultIdentity(project);
  const identity = {
    ...lookFor(project, own),
    color: projectIconColor(
      mode,
      project,
      color ?? own.color,
      mode === "accent" ? themeAccent() : FALLBACK_ACCENT,
    ),
  };
  const mood = active ? "working" : identity.restingMood;
  const frame = useIdentityFrame(mood, !active);
  return (
    <IdentitySvg
      identity={identity}
      mood={mood}
      frame={frame}
      className={`project-icon ${active ? "mascot-active" : ""} ${className}`}
    />
  );
}
