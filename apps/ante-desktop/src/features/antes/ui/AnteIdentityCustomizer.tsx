import { useState, type ReactNode } from "react";
import {
  ANTE_PALETTE,
  BRAND_PALETTE,
  POSES,
  EMOTES,
  EYES,
  GLASSES,
  MOODS,
  RESTING_MOODS,
  randomIdentity,
  type AnteIdentity,
  type AnteMood,
} from "@ante/identity";
import { resetAnteIdentity, saveAnteIdentity } from "../model/anteIdentity";
import { identityMood, useAnteIdentity, useIdentityFrame } from "../hooks/useAnteIdentity";
import { IdentitySvg } from "./AnteAvatar";
import { playCue } from "../../settings/model/sounds";

const LABEL: Record<string, string> = {
  "needs-you": "Needs you",
  q: "?",
  bang: "!",
  z: "Zzz",
};
const label = (value: string) =>
  LABEL[value] ?? value.charAt(0).toUpperCase() + value.slice(1);

/** One compact row: the label in a narrow column, its options beside it. */
function Field({ title, children }: { title: string; children: ReactNode }) {
  return (
    <div className="grid grid-cols-[4rem_minmax(0,1fr)] items-start gap-1.5">
      <span className="pt-[3px] text-[11px] font-medium text-content/70">{title}</span>
      <div role="group" aria-label={title} className="flex flex-wrap gap-0.5">
        {children}
      </div>
    </div>
  );
}

function Chip({
  selected,
  onClick,
  children,
}: {
  selected: boolean;
  onClick: () => void;
  children: ReactNode;
}) {
  return (
    <button
      type="button"
      aria-pressed={selected}
      onClick={onClick}
      className={`h-[22px] rounded-[5px] px-[6px] text-[11px] leading-none ${
        selected
          ? "bg-content/15 font-medium text-content"
          : "text-content/70 hover:bg-content/10"
      }`}
    >
      {children}
    </button>
  );
}

/**
 * A compact take on the pfp maker for one Ante: a live preview, a picker for
 * every identity field, and Randomise. Every change saves at once.
 */
export function AnteIdentityCustomizer({
  anteId,
  color,
  onColor,
}: {
  anteId: string;
  /** The Ante's own color, shown until it saves an identity. */
  color?: string;
  /** Called when the identity's color changes, to keep the Ante's own in step. */
  onColor?: (color: string) => void;
}) {
  // Edits the Ante's saved look, whatever the Ante looks setting draws.
  const identity = useAnteIdentity(anteId, color, true);
  const [preview, setPreview] = useState<AnteMood | null>(null);
  const mood = preview ?? identityMood(identity, "idle");
  const frame = useIdentityFrame(mood, !!identity.still);

  const change = (patch: Partial<AnteIdentity>) => {
    const next = { ...identity, ...patch };
    if (next.quietSound) playCue("mascot");
    void saveAnteIdentity(anteId, next);
    if (patch.color) onColor?.(patch.color);
  };
  const randomise = () => {
    const next = { ...randomIdentity(), background: "none" as const, still: identity.still, quietSound: identity.quietSound };
    setPreview(null);
    void saveAnteIdentity(anteId, next);
    onColor?.(next.color);
  };
  const reset = async () => {
    setPreview(null);
    const next = await resetAnteIdentity(anteId, { color });
    onColor?.(next.color);
  };

  return (
    <div className="flex flex-col gap-1.5" data-ante-customizer>
      <div className="flex items-center gap-2.5 border-b border-stroke pb-2">
        <IdentitySvg identity={identity} mood={mood} frame={frame} className="size-16 shrink-0" />
        <div className="flex min-w-0 flex-1 flex-col gap-1.5">
          <div className="grid grid-cols-3 gap-0.5" aria-label="Preview">
            {MOODS.map((value) => (
              <Chip
                key={value}
                selected={mood === value}
                onClick={() => {
                  setPreview(value);
                  if (identity.quietSound) playCue("mascot");
                }}
              >
                {label(value)}
              </Chip>
            ))}
          </div>
          <div className="flex gap-1">
            <button
              type="button"
              onClick={randomise}
              className="h-6 flex-1 rounded-md bg-content/10 text-[11px] font-medium text-content hover:bg-content/15"
            >
              Randomise
            </button>
            <button
              type="button"
              onClick={() => void reset()}
              className="h-6 rounded-md px-2.5 text-[11px] text-content/60 hover:bg-content/8"
            >
              Default
            </button>
          </div>
        </div>
      </div>
      <Field title="Color">
        {(ANTE_PALETTE.includes(identity.color as never) && !(BRAND_PALETTE as readonly string[]).includes(identity.color)
          ? [...BRAND_PALETTE, identity.color]
          : BRAND_PALETTE
        ).map((value) => (
          <button
            key={value}
            type="button"
            aria-label={`Color ${value}`}
            aria-pressed={identity.color === value}
            onClick={() => change({ color: value })}
            className={`mr-1 size-4 rounded-full border border-content/20 ${
              identity.color === value ? "ring-2 ring-content/70 ring-offset-1 ring-offset-background-base" : ""
            }`}
            style={{ backgroundColor: value }}
          />
        ))}
      </Field>
      <Field title="Eyes">
        {EYES.map((value) => (
          <Chip key={value} selected={identity.eyes === value} onClick={() => change({ eyes: value })}>
            {label(value)}
          </Chip>
        ))}
      </Field>
      <Field title="Accessory">
        {GLASSES.map((value) => (
          <Chip key={value} selected={identity.glasses === value} onClick={() => change({ glasses: value })}>
            {label(value)}
          </Chip>
        ))}
        <span aria-hidden className="mx-0.5 w-px self-stretch bg-content/10" />
        <Chip selected={identity.blush} onClick={() => change({ blush: !identity.blush })}>
          Blush
        </Chip>
      </Field>
      <Field title="Pose">
        {POSES.map((value) => (
          <Chip key={value} selected={(identity.pose ?? "auto") === value} onClick={() => {
            setPreview(null);
            change({ pose: value });
          }}>
            {label(value)}
          </Chip>
        ))}
      </Field>
      <Field title="Resting">
        {RESTING_MOODS.map((value) => (
          <Chip
            key={value}
            selected={identity.restingMood === value}
            onClick={() => {
              setPreview(null);
              change({ restingMood: value });
            }}
          >
            {label(value)}
          </Chip>
        ))}
      </Field>
      <Field title="Emote">
        {EMOTES.map((value) => (
          <Chip key={value} selected={identity.emote === value} onClick={() => change({ emote: value })}>
            {label(value)}
          </Chip>
        ))}
      </Field>
      <div className="flex flex-wrap justify-between gap-1 border-t border-stroke pt-2">
        <Field title="Motion">
          <Chip selected={!identity.still} onClick={() => change({ still: false })}>On</Chip>
          <Chip selected={!!identity.still} onClick={() => change({ still: true })}>Still</Chip>
        </Field>
        <Field title="Sound">
          <Chip selected={!identity.quietSound} onClick={() => change({ quietSound: false })}>Off</Chip>
          <Chip selected={!!identity.quietSound} onClick={() => change({ quietSound: true })}>Quiet</Chip>
        </Field>
      </div>
    </div>
  );
}
