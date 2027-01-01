import { IDENTITY_GRID, identityRects, type AnteIdentity, type AnteMood } from "@ante/identity";
import { useAnteIdentity, useIdentityFrame, identityMood } from "../hooks/useAnteIdentity";

/** An identity drawn as the grid's rects, at whichever mood and frame. */
export function IdentitySvg({
  identity,
  mood,
  frame = 0,
  className = "size-7 shrink-0",
}: {
  identity: AnteIdentity;
  mood?: AnteMood;
  frame?: number;
  className?: string;
}) {
  return (
    <svg
      aria-hidden
      viewBox={`0 0 ${IDENTITY_GRID} ${IDENTITY_GRID}`}
      overflow="visible"
      shapeRendering="crispEdges"
      className={`pixel-mascot ${className}`}
    >
      {identityRects({ ...identity, background: "none" }, { mood, frame }).map(({ x, y, w, h, fill }, i) => (
        <rect key={i} x={x} y={y} width={w} height={h} fill={fill} />
      ))}
    </svg>
  );
}

/**
 * An Ante's avatar: its saved identity (or the default from its id), its mood
 * following live `status`. `still` holds frame 0, for avatars repeated in lists.
 */
export function AnteAvatar({
  anteId,
  color,
  status,
  still = false,
  className,
}: {
  anteId: string;
  /** The Ante's own palette color, used while it has no saved identity. */
  color?: string;
  status?: string;
  still?: boolean;
  className?: string;
}) {
  const identity = useAnteIdentity(anteId, color);
  const mood = identityMood(identity, status);
  const frame = useIdentityFrame(mood, still || !!identity.still);
  return <IdentitySvg identity={identity} mood={mood} frame={frame} className={className} />;
}
