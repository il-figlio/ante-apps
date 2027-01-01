/**
 * A small pixel-style "NEW" tag: square corners, a stepped (stair-cut) outline and a monospace caps label
 * in the accent colour. The corner notches are `box-shadow` steps, so it stays crisp at any scale.
 */
export function PixelNewBadge({ className = "" }: { className?: string }) {
  return (
    <span
      data-testid="whats-new-badge"
      role="status"
      aria-label="New"
      className={`inline-flex shrink-0 select-none items-center bg-accent px-1 font-mono text-[9px] font-bold uppercase leading-[12px] tracking-wider text-background-base ${className}`}
      style={{
        imageRendering: "pixelated",
        // One-pixel steps around the corners instead of a border-radius.
        clipPath:
          "polygon(0 2px, 1px 2px, 1px 1px, 2px 1px, 2px 0, calc(100% - 2px) 0, calc(100% - 2px) 1px, calc(100% - 1px) 1px, calc(100% - 1px) 2px, 100% 2px, 100% calc(100% - 2px), calc(100% - 1px) calc(100% - 2px), calc(100% - 1px) calc(100% - 1px), calc(100% - 2px) calc(100% - 1px), calc(100% - 2px) 100%, 2px 100%, 2px calc(100% - 1px), 1px calc(100% - 1px), 1px calc(100% - 2px), 0 calc(100% - 2px))",
      }}
    >
      new
    </span>
  );
}
