import { capMode } from "@/features/models/access";
import { effortLabel } from "@/features/models/modelChoice";
import { useSessionChoice } from "@/features/models/sessionChoice";
import { useModelCatalog } from "@/features/models/useModelCatalog";
import type { ModelCatalog, RuntimeMode } from "@/features/models/types";
import type { Ante } from "@/features/workspace/types";
import { anteConversationId } from "@/features/workspace/WorkspaceProvider";

/** The access mode an Ante's chat and its picker show, sent with each message (`shownMode`): picked,
 *  else the desktop's, never above auto. */
export const anteAccess = (accessPick: RuntimeMode | null, catalog: ModelCatalog | null, fallback: RuntimeMode) =>
  accessPick ?? capMode(catalog?.current?.runtimeMode) ?? fallback;

/**
 * The model an Ante runs with, named as a session's: a pick made on this phone,
 * else what the desktop says its conversation runs with, else the catalog's.
 * Its models are read again each time the desktop makes a change picked here, or
 * says that the Ante runs with something else: that list, whatever it says, takes over from the pick.
 */
export function useAnteModel(ante: Ante | undefined) {
  const conversationId = ante ? anteConversationId(ante.id) : undefined;
  const { chosen, access, accessPick, made } = useSessionChoice(undefined, conversationId);
  const { catalog } = useModelCatalog(conversationId, conversationId, `made:${made} ${ante?.harness} ${ante?.model} ${ante?.runtimeMode}`);
  const current = chosen?.pick ?? catalog?.current;
  const entry = catalog?.models.find((model) => model.id === current?.model);
  return {
    conversationId,
    model: chosen?.name ?? entry?.name ?? current?.model ?? ante?.model ?? "",
    harness: current?.harness ?? ante?.harness,
    effort: current ? effortLabel(entry, current) : undefined,
    access: anteAccess(accessPick, catalog, access),
  };
}
