import type {
  FigureGalleryAttachmentUpdate,
  FigureGalleryFormulaUpdate,
} from "../../domain/figureGallery";
import type { FigureGalleryIndex } from "../../services/results/figureGalleryIndex";
import type {
  FigureResultCommitEvent,
  FigureResultStore,
} from "../../services/results/figureResultStore";

type GalleryChangeStore = Pick<FigureResultStore, "subscribeCommits">;
type GalleryChangeIndex = Pick<FigureGalleryIndex, "loadEntry">;

/**
 * Projects the canonical result-store change bus into per-entry Gallery
 * updates. Loads are generation-guarded so an older disk read cannot overwrite
 * a later approve/reject/review commit.
 */
export function subscribeGalleryFormulaChanges(
  resultStore: GalleryChangeStore,
  galleryIndex: GalleryChangeIndex,
  listener: (update: FigureGalleryFormulaUpdate) => void,
  reportError: (error: Error) => void,
  attachmentListener?: (update: FigureGalleryAttachmentUpdate) => void,
): () => void {
  const generations = new Map<string, number>();
  let disposed = false;
  const projectCommit = (event: FigureResultCommitEvent): void => {
    if (disposed) return;
    if (!event.resultID) {
      if (event.origin === "storage-maintenance") {
        attachmentListener?.({
          attachmentKey: event.attachmentKey,
          libraryID: event.libraryID,
        });
      }
      return;
    }
    const entryID = `${event.libraryID}:${event.attachmentKey}:${event.resultID}`;
    const generation = (generations.get(entryID) ?? 0) + 1;
    generations.set(entryID, generation);
    void galleryIndex
      .loadEntry(event.libraryID, event.attachmentKey, event.resultID)
      .then((entry) => {
        if (
          disposed ||
          !entry ||
          entry.kind !== "formula" ||
          generations.get(entryID) !== generation
        ) {
          return;
        }
        listener({
          entryID,
          formulaHumanApproved: entry.formulaHumanApproved === true,
          formulaStatus: entry.formulaStatus ?? "unrecognized",
          ...(entry.latex === undefined ? {} : { latex: entry.latex }),
        });
      })
      .catch((error) => {
        if (!disposed && generations.get(entryID) === generation) {
          reportError(toError(error));
        }
      });
  };
  const unsubscribe = resultStore.subscribeCommits(projectCommit);
  return () => {
    disposed = true;
    generations.clear();
    unsubscribe();
  };
}

function toError(value: unknown): Error {
  return value instanceof Error ? value : new Error(String(value));
}
