import type { FigureGalleryViewMode } from "../../domain/figureGallery";

export type GalleryResultPresentation =
  | "results"
  | "filtered-inline"
  | "filtered-global"
  | "library-empty";

export function getGalleryResultPresentation(
  totalEntries: number,
  filteredEntries: number,
  viewMode: FigureGalleryViewMode,
): GalleryResultPresentation {
  if (filteredEntries > 0) return "results";
  if (totalEntries === 0) return "library-empty";
  return viewMode === "document-tree" ? "filtered-inline" : "filtered-global";
}
