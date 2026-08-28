import * as assert from "node:assert/strict";
import test from "node:test";
import type { FigureGalleryViewMode } from "../src/domain/figureGallery";
import { getGalleryResultPresentation } from "../src/features/gallery/galleryViewState";

const viewModes: readonly FigureGalleryViewMode[] = [
  "document-tree",
  "waterfall",
  "document-columns",
];

test("keeps only the document-tree workspace visible for an empty filter", () => {
  assert.equal(
    getGalleryResultPresentation(99, 0, "document-tree"),
    "filtered-inline",
  );
  assert.equal(
    getGalleryResultPresentation(99, 0, "waterfall"),
    "filtered-global",
  );
  assert.equal(
    getGalleryResultPresentation(99, 0, "document-columns"),
    "filtered-global",
  );
});

test("distinguishes an empty library from filtered and populated results", () => {
  for (const viewMode of viewModes) {
    assert.equal(getGalleryResultPresentation(0, 0, viewMode), "library-empty");
    assert.equal(getGalleryResultPresentation(99, 1, viewMode), "results");
  }
});
