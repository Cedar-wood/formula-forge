import * as assert from "node:assert/strict";
import test from "node:test";
import {
  buildFormulaReviewDocumentOrdinals,
  FORMULA_REVIEW_ALL_DOCUMENTS,
  filterFormulaReviewQueue,
  filterFormulaReviewQueueByDocument,
  getAdjacentFormulaReviewEntryID,
  getFormulaReviewAttachmentKey,
  getFormulaReviewDocumentKey,
  getFormulaReviewDocumentOrdinal,
  getFormulaReviewPageKey,
  getFormulaReviewPageOrdinal,
  groupFormulaReviewQueue,
  isFormulaReviewEqualGenerationConflict,
  normalizeFormulaPaperReference,
  searchFormulaReviewQueue,
  shouldShowFormulaReviewLibraryName,
  shouldApplyFormulaReviewUpdate,
  shouldWarnBeforeFormulaCopy,
  type FormulaReviewQueueEntry,
} from "../src/domain/formulaReview";

const entries = [
  entry("first", "provisional"),
  entry("second", "needs-human"),
  entry("third", "approved"),
  entry("fourth", "rejected"),
  entry("fifth", "stale"),
];

test("filters formula cases without mutating queue order", () => {
  const unrecognized = entry("unrecognized", "unrecognized");
  assert.deepEqual(
    filterFormulaReviewQueue([...entries, unrecognized], "pending").map(
      ({ id }) => id,
    ),
    ["first", "second", "unrecognized"],
  );
  assert.deepEqual(filterFormulaReviewQueue([unrecognized], "unrecognized"), [
    unrecognized,
  ]);
  assert.deepEqual(
    filterFormulaReviewQueue(entries, "approved").map(({ id }) => id),
    ["third"],
  );
  const all = filterFormulaReviewQueue(entries, "all");
  assert.deepEqual(all, entries);
  assert.notEqual(all, entries);
});

test("navigates only within the visible review queue", () => {
  assert.equal(getAdjacentFormulaReviewEntryID(entries, undefined, 1), "first");
  assert.equal(getAdjacentFormulaReviewEntryID(entries, "second", -1), "first");
  assert.equal(getAdjacentFormulaReviewEntryID(entries, "second", 1), "third");
  assert.equal(getAdjacentFormulaReviewEntryID(entries, "fifth", 1), undefined);
});

test("warns for every non-approved copy", () => {
  for (const value of entries) {
    assert.equal(
      shouldWarnBeforeFormulaCopy(value.status),
      value.status !== "approved",
    );
  }
});

test("groups review navigation by document, PDF, and page", () => {
  const grouped = groupFormulaReviewQueue([
    { ...entry("first", "provisional"), pageIndex: 0, pageLabel: "1" },
    { ...entry("second", "provisional"), pageIndex: 1, pageLabel: "2" },
    {
      ...entry("third", "provisional"),
      attachmentKey: "OTHER",
      attachmentTitle: "Appendix.pdf",
      documentItemKey: "OTHER-DOCUMENT",
      documentTitle: "Other paper",
      pageIndex: 0,
      pageLabel: "1",
    },
  ]);

  assert.equal(grouped.length, 2);
  assert.equal(grouped[0].documentTitle, "first");
  assert.deepEqual(
    grouped[0].attachments[0].pages.map(({ entries: pageEntries }) =>
      pageEntries.map(({ id }) => id),
    ),
    [["first"], ["second"]],
  );
  assert.deepEqual(
    grouped[1].attachments[0].pages[0].entries.map(({ id }) => id),
    ["third"],
  );
});

test("merges multiple PDFs below the same top-level Zotero item", () => {
  const grouped = groupFormulaReviewQueue([
    {
      ...entry("main", "provisional"),
      attachmentKey: "MAIN-PDF",
      attachmentTitle: "Main.pdf",
      documentItemKey: "PAPER",
      documentTitle: "Shared paper",
    },
    {
      ...entry("supplement", "provisional"),
      attachmentKey: "SUPPLEMENT-PDF",
      attachmentTitle: "Supplement.pdf",
      documentItemKey: "PAPER",
      documentTitle: "Shared paper",
    },
  ]);

  assert.equal(grouped.length, 1);
  assert.deepEqual(
    grouped[0].attachments.map(({ attachmentKey }) => attachmentKey),
    ["MAIN-PDF", "SUPPLEMENT-PDF"],
  );
});

test("keeps same-title documents distinguishable by library at group level", () => {
  const firstLibrary = {
    ...entry("first", "provisional"),
    documentTitle: "Shared paper title",
    libraryID: 1,
    libraryName: "My Library",
  };
  const groupLibrary = {
    ...entry("second", "provisional"),
    attachmentKey: "GROUP-ATTACHMENT",
    documentItemKey: "GROUP-DOCUMENT",
    documentTitle: "Shared paper title",
    libraryID: 8,
    libraryName: "Research Group",
  };

  const grouped = groupFormulaReviewQueue([firstLibrary, groupLibrary]);

  assert.equal(grouped.length, 2);
  assert.deepEqual(
    grouped.map(({ documentTitle, libraryID, libraryName }) => ({
      documentTitle,
      libraryID,
      libraryName,
    })),
    [
      {
        documentTitle: "Shared paper title",
        libraryID: 1,
        libraryName: "My Library",
      },
      {
        documentTitle: "Shared paper title",
        libraryID: 8,
        libraryName: "Research Group",
      },
    ],
  );
  assert.equal(shouldShowFormulaReviewLibraryName(grouped), true);
  assert.equal(shouldShowFormulaReviewLibraryName([grouped[0]]), false);
});

test("does not merge same-title Zotero items with different keys", () => {
  const grouped = groupFormulaReviewQueue([
    {
      ...entry("first", "provisional"),
      documentItemKey: "DOCUMENT-A",
      documentTitle: "Shared paper title",
    },
    {
      ...entry("second", "provisional"),
      attachmentKey: "ATTACHMENT-B",
      documentItemKey: "DOCUMENT-B",
      documentTitle: "Shared paper title",
    },
  ]);

  assert.deepEqual(
    grouped.map(({ documentItemKey }) => documentItemKey),
    ["DOCUMENT-A", "DOCUMENT-B"],
  );
});

test("shows library ownership only when the current queue spans libraries", () => {
  assert.equal(shouldShowFormulaReviewLibraryName([]), false);
  assert.equal(
    shouldShowFormulaReviewLibraryName([
      entry("first", "provisional"),
      entry("second", "provisional"),
    ]),
    false,
  );
  assert.equal(
    shouldShowFormulaReviewLibraryName([
      entry("first", "provisional"),
      { ...entry("second", "provisional"), libraryID: 2 },
    ]),
    true,
  );
});

test("filters the visible queue by document without changing stable numbering", () => {
  const first = entry("first", "provisional");
  const second = { ...entry("second", "provisional"), pageIndex: 1 };
  const other = {
    ...entry("other", "provisional"),
    attachmentKey: "OTHER",
    documentItemKey: "OTHER-DOCUMENT",
  };
  const queue = [first, second, other];

  assert.equal(getFormulaReviewDocumentKey(first), "1:DOCUMENT");
  assert.equal(getFormulaReviewAttachmentKey(first), "1:ATTACHMENT");
  assert.equal(getFormulaReviewPageKey(first), "1:ATTACHMENT:0");
  assert.deepEqual(
    filterFormulaReviewQueueByDocument(
      queue,
      getFormulaReviewDocumentKey(first),
    ).map(({ id }) => id),
    ["first", "second"],
  );
  assert.deepEqual(
    filterFormulaReviewQueueByDocument(queue, FORMULA_REVIEW_ALL_DOCUMENTS),
    queue,
  );
  assert.equal(getFormulaReviewDocumentOrdinal(queue, second), 2);
  assert.equal(getFormulaReviewDocumentOrdinal([other], first), 1);
});

test("keeps a paper label separate from the stable workbench number", () => {
  assert.equal(normalizeFormulaPaperReference(" (B2) "), "(B2)");
  assert.equal(normalizeFormulaPaperReference(". (C3)"), "(C3)");
  assert.equal(normalizeFormulaPaperReference("Formula S1"), "Formula S1");
  assert.equal(normalizeFormulaPaperReference("   "), undefined);
});

test("derives the PDF-wide review number from page and coordinates", () => {
  const later = {
    ...entry("later", "provisional"),
    pageIndex: 2,
    rect: [40, 50, 60, 70] as FormulaReviewQueueEntry["rect"],
  };
  const earlier = {
    ...entry("earlier", "provisional"),
    pageIndex: 0,
    rect: [10, 20, 30, 40] as FormulaReviewQueueEntry["rect"],
  };

  assert.equal(getFormulaReviewDocumentOrdinal([later, earlier], earlier), 1);
  assert.equal(getFormulaReviewDocumentOrdinal([later, earlier], later), 2);
  assert.deepEqual(
    searchFormulaReviewQueue([later], "review 2", [later, earlier]).map(
      ({ id }) => id,
    ),
    ["later"],
  );
});

test("searches document metadata and candidate LaTeX and keeps stable ordinals", () => {
  const first = {
    ...entry("first", "provisional"),
    candidates: [
      {
        createdAt: "2026-08-27T00:00:00.000Z",
        id: "candidate-1",
        latex: "\\sum_{i=1}^n x_i",
        source: "recognition" as const,
      },
    ],
    comment: "Manually edited note",
    documentCreators: ["Ada Lovelace", "Emmy Noether"],
    documentYear: "2026",
    paperReference: "(A1)",
  };
  const second = {
    ...entry("second", "provisional"),
    documentTitle: "Document match",
  };

  assert.deepEqual(
    searchFormulaReviewQueue([first, second], "SUM x_i").map(({ id }) => id),
    ["first"],
  );
  assert.deepEqual(
    searchFormulaReviewQueue([first, second], "document match").map(
      ({ id }) => id,
    ),
    ["second"],
  );
  assert.deepEqual(
    searchFormulaReviewQueue([first, second], "A1").map(({ id }) => id),
    ["first"],
  );
  assert.deepEqual(
    searchFormulaReviewQueue([first, second], "Noether 2026").map(
      ({ id }) => id,
    ),
    ["first"],
  );
  assert.deepEqual(
    searchFormulaReviewQueue([second], "review 2", [first, second]).map(
      ({ id }) => id,
    ),
    ["second"],
  );
  assert.equal(getFormulaReviewPageOrdinal([first, second], second), 2);
  assert.equal(
    getFormulaReviewPageOrdinal([second], { ...second, id: "missing" }),
    1,
  );
});

test("precomputes PDF-wide ordinals once for large searches", () => {
  let pageIndexReads = 0;
  const manyEntries = Array.from({ length: 1_000 }, (_, index) => {
    const value = entry(`case-${index}`, "provisional");
    Object.defineProperty(value, "pageIndex", {
      enumerable: true,
      get: () => {
        pageIndexReads++;
        return 999 - index;
      },
    });
    return value;
  });

  const ordinals = buildFormulaReviewDocumentOrdinals(manyEntries);
  assert.equal(ordinals.get("case-0"), 1_000);
  assert.deepEqual(
    searchFormulaReviewQueue(manyEntries, "review 1000").map(({ id }) => id),
    ["case-0"],
  );
  assert.ok(
    pageIndexReads < 100_000,
    `ordinal calculation read pageIndex ${pageIndexReads} times`,
  );
});

test("combines document range and search as an explicit intersection", () => {
  const first = {
    ...entry("first", "provisional"),
    documentCreators: ["Ada Lovelace"],
  };
  const second = {
    ...entry("second", "provisional"),
    attachmentKey: "SECOND-PDF",
    documentCreators: ["Emmy Noether"],
    documentItemKey: "SECOND-DOCUMENT",
  };
  const queue = [first, second];
  const firstDocument = filterFormulaReviewQueueByDocument(
    queue,
    getFormulaReviewDocumentKey(first),
  );

  assert.deepEqual(
    searchFormulaReviewQueue(firstDocument, "Lovelace", queue).map(
      ({ id }) => id,
    ),
    ["first"],
  );
  assert.deepEqual(
    searchFormulaReviewQueue(firstDocument, "Noether", queue),
    [],
  );
});

test("orders review updates by generation and validates equal-generation data", () => {
  const current = {
    ...entry("first", "provisional"),
    revision: 2,
    sourceGeneration: 7,
    updatedAt: "2026-08-27T00:00:02.000Z",
  };
  const olderGeneration = {
    ...current,
    revision: 99,
    sourceGeneration: 6,
    updatedAt: "2026-08-27T00:00:03.000Z",
  };
  const newerRevision = { ...current, revision: 3 };
  assert.equal(
    shouldApplyFormulaReviewUpdate(current, undefined, {
      entry: olderGeneration,
      entryID: current.id,
      generation: olderGeneration.sourceGeneration,
      kind: "upsert",
    }),
    false,
  );
  assert.equal(
    shouldApplyFormulaReviewUpdate(current, 8, {
      entry: { ...current, sourceGeneration: 8 },
      entryID: current.id,
      generation: 8,
      kind: "upsert",
    }),
    false,
  );
  assert.equal(
    shouldApplyFormulaReviewUpdate(current, undefined, {
      entryID: current.id,
      generation: 7,
      kind: "delete",
    }),
    false,
  );
  assert.equal(
    shouldApplyFormulaReviewUpdate(current, undefined, {
      entry: { ...current, sourceGeneration: 8 },
      entryID: current.id,
      generation: 8,
      kind: "upsert",
    }),
    true,
  );
  assert.equal(
    isFormulaReviewEqualGenerationConflict(current, undefined, {
      entry: { ...current },
      entryID: current.id,
      generation: 7,
      kind: "upsert",
    }),
    false,
  );
  assert.equal(
    isFormulaReviewEqualGenerationConflict(current, undefined, {
      entry: newerRevision,
      entryID: current.id,
      generation: 7,
      kind: "upsert",
    }),
    true,
  );
});

function entry(
  id: string,
  status: FormulaReviewQueueEntry["status"],
): FormulaReviewQueueEntry {
  return {
    attachmentKey: "ATTACHMENT",
    attachmentTitle: "Paper.pdf",
    candidates: [],
    comment: "",
    documentItemKey: "DOCUMENT",
    documentTitle: id,
    id,
    imageIdentity: "sha256:image",
    libraryID: 1,
    libraryName: "My Library",
    pageIndex: 0,
    pageLabel: "1",
    rect: [0, 0, 10, 10],
    resultID: id,
    revision: 1,
    reviews: [],
    sourceGeneration: 1,
    status,
    updatedAt: "2026-08-27T00:00:00.000Z",
  };
}
