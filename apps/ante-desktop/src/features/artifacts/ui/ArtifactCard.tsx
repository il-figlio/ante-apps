import { ArrowUpRight, File, PanelRight } from "../../../shared/ui/icons";
import { useReferenceHint } from "../../../shared/ui/useReferenceHint";
import { artifactLabel, type ArtifactCard as Card } from "../artifacts";

export function ArtifactIcon({
  kind,
  className,
}: {
  kind: Card["kind"];
  className?: string;
}) {
  const Icon = kind === "html" ? PanelRight : File;
  return <Icon className={className} strokeWidth={1.75} />;
}

/** A quiet inline reference. The summary is available on hover or focus. */
export function ArtifactCard({
  card,
  onOpen,
}: {
  card: Card;
  onOpen?: (id: string) => void;
}) {
  const label = artifactLabel(card.kind);
  const { trigger, hint, close } = useReferenceHint(
    onOpen ? card.title : undefined,
    card.summary?.trim() || label,
  );
  return (
    <>
      <button
        {...trigger}
        type="button"
        data-artifact-card={card.id}
        aria-label={`Open ${label.toLowerCase()} ${card.title}`}
        onClick={() => {
          close();
          onOpen?.(card.id);
        }}
        disabled={!onOpen}
        className="group/reference inline-flex min-h-8 w-fit min-w-0 max-w-[min(26rem,100%)] items-center gap-1.5 rounded-md px-1 py-1 text-left text-content/80 hover:text-content focus-visible:outline-none focus-visible:ring-1 focus-visible:ring-accent disabled:opacity-60"
      >
        <ArtifactIcon
          kind={card.kind}
          className="size-3.5 shrink-0 text-content/60"
        />
        <span className="min-w-0 truncate text-[13px] underline decoration-content/25 underline-offset-4 group-hover/reference:decoration-current">
          {card.title}
        </span>
        {onOpen && <ArrowUpRight aria-hidden className="size-3 shrink-0 opacity-50 group-hover/reference:opacity-100" />}
      </button>
      {hint}
    </>
  );
}
