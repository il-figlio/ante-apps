import { askFirst } from "../../../platform/tauri/askFirst";
import { useEffect, useRef, useState } from "react";
import { Copy, PanelRightToggle, Trash2 } from "../../../shared/ui/icons";
import { copyMessage } from "../../../platform/tauri/clipboard";
import { IconButton } from "../../../app/shell/titlebar/TitleBar";
import { AnteSidebarHeader } from "../../antes/ui/AnteSidebar";
import { PageHeader } from "../../antes/ui/antePanelParts";
import { ARTIFACT_CHANGED, artifactLabel, deleteArtifact } from "../artifacts";
import { ArtifactContent, useArtifact } from "./ArtifactContent";

/**
 * A document's title, body and actions. With `onBack` it is a page over a
 * list, whose back button and Escape return to that list.
 */
export function ArtifactReader({
  id,
  onBack,
  onClose,
  onOpenFile,
}: {
  id: string;
  onBack?: () => void;
  onClose: () => void;
  onOpenFile?: (path: string) => void;
}) {
  const leave = onBack ?? onClose;
  const { artifact, loaded, error, setError } = useArtifact(id);
  const [copied, setCopied] = useState(false);
  const [deleting, setDeleting] = useState(false);
  const mounted = useRef(true);
  useEffect(() => {
    mounted.current = true;
    return () => {
      mounted.current = false;
    };
  }, []);
  useEffect(() => setCopied(false), [id]);
  useEffect(() => {
    const escape = (event: KeyboardEvent) => {
      if (event.key === "Escape" && !event.defaultPrevented) {
        event.preventDefault();
        leave();
      }
    };
    window.addEventListener("keydown", escape);
    return () => window.removeEventListener("keydown", escape);
  }, [leave]);

  const label = artifact ? artifactLabel(artifact.kind) : "Document";
  const noun = label.toLowerCase();
  const onDelete = async () => {
    if (!artifact || deleting || !(await askFirst(`Delete “${artifact.title}”? This can’t be undone.`)))
      return;
    setDeleting(true);
    setError(null);
    try {
      await deleteArtifact(artifact.id, artifact.updatedAt);
      if (mounted.current) leave();
    } catch (reason) {
      setError(
        reason === ARTIFACT_CHANGED
          ? `This ${noun} was not deleted, because it changed since you opened it. Open it again to see the new version.`
          : `Could not delete this ${noun}.`,
      );
    } finally {
      setDeleting(false);
    }
  };
  const actions = artifact ? (
    <>
      <IconButton
        label={`Delete ${noun}`}
        disabled={deleting}
        onClick={() => void onDelete()}
      >
        <Trash2 className="size-3.5" />
      </IconButton>
      <IconButton
        label={copied ? "Copied" : `Copy ${noun}`}
        onClick={() =>
          void copyMessage(artifact.body).then(
            () => setCopied(true),
            () => setError(`Could not copy this ${noun}.`),
          )
        }
      >
        <Copy className="size-3.5" />
      </IconButton>
    </>
  ) : null;
  return (
    <>
      {onBack ? (
        <PageHeader title={artifact?.title ?? label} onBack={onBack}>
          {actions}
          <IconButton label="Hide overview" active onClick={onClose}>
            <PanelRightToggle className="size-3.5" strokeWidth={1.75} />
          </IconButton>
        </PageHeader>
      ) : (
        <AnteSidebarHeader title={label} onClose={onClose} actions={actions} />
      )}
      <div className="artifact-viewport min-h-0 min-w-0 flex-1 overflow-auto overscroll-contain">
        {!loaded ? (
          <p role="status" className="text-[13px] text-content/50">
            Loading document…
          </p>
        ) : error && !artifact ? (
          <p role="alert" className="text-[13px] text-content/65">
            {error}
          </p>
        ) : !artifact ? (
          <p role="status" className="text-[13px] text-content/50">
            This document is no longer available.
          </p>
        ) : (
          <article data-artifact-reader={artifact.id} className="min-w-0 max-w-full">
            <ArtifactContent artifact={artifact} onOpenFile={onOpenFile} />
            {error ? (
              <p role="alert" className="mt-3 text-[12px] text-content/60">
                {error}
              </p>
            ) : null}
            <span role="status" className="sr-only">
              {copied ? `${label} copied` : ""}
            </span>
          </article>
        )}
      </div>
    </>
  );
}
