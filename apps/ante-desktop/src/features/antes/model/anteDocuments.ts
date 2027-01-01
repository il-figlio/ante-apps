import { artifactCards, type ArtifactCard } from "../../artifacts/artifacts";
import type { Block } from "../../sessions/model/session";
import type { LaunchedSessionView } from "./anteSpawnedSessions";

/** A document in the agent's Documents tab, and the session it came from. */
export type AnteDocumentCard = ArtifactCard & {
  /** Set for a launched session's artifact: that session's id and title. */
  source?: { sessionId: string; title: string };
};

/**
 * The agent's own artifacts, then those of the sessions it launched, each
 * labelled with its session (J-3). Read from the sessions, never copied; an
 * id the agent already shows is not repeated. Oldest first, like the agent's.
 */
export function anteDocumentCards(
  anteBlocks: readonly Block[],
  views: ReadonlyMap<string, LaunchedSessionView>,
): AnteDocumentCard[] {
  const cards: AnteDocumentCard[] = artifactCards(anteBlocks);
  const seen = new Set(cards.map((card) => card.id));
  for (const [sessionId, view] of views) {
    for (const card of view.outputs?.artifacts ?? []) {
      if (seen.has(card.id)) continue;
      seen.add(card.id);
      cards.push({ ...card, source: { sessionId, title: view.title } });
    }
  }
  return cards;
}
