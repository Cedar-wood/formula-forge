import * as assert from "node:assert/strict";
import test from "node:test";
import {
  buildFormulaReviewDocumentOrdinals,
  searchFormulaReviewQueue,
  type FormulaReviewQueueEntry,
} from "../src/domain/formulaReview";
import { measureDebouncedUpdateP95 } from "./support/debouncedPerformanceGate";

const REVIEW_SEARCH_DEBOUNCE_MS = 120;
const REVIEW_SEARCH_P95_BUDGET_MS = 300;

test("updates a 1,000-formula Review search within the 300 ms P95 interaction budget", async () => {
  const entries = Array.from({ length: 1_000 }, (_, index) =>
    reviewEntry(index),
  );
  const ordinals = buildFormulaReviewDocumentOrdinals(entries);
  let renderedRows: readonly { id: string; label: string }[] = [];

  const result = await measureDebouncedUpdateP95({
    debounceMs: REVIEW_SEARCH_DEBOUNCE_MS,
    nextFrame: (callback) => setImmediate(callback),
    samples: 7,
    update: (sample) => {
      const target = 993 + sample;
      renderedRows = searchFormulaReviewQueue(
        entries,
        `needle-${target}`,
        entries,
        ordinals,
      ).map(({ id, pageLabel }) => ({ id, label: `Formula ${pageLabel}` }));
      assert.deepEqual(renderedRows, [
        { id: `formula-${target}`, label: `Formula ${target + 1}` },
      ]);
    },
  });

  assert.ok(renderedRows.length > 0);
  assert.ok(
    result.p95Ms <= REVIEW_SEARCH_P95_BUDGET_MS,
    `1,000-entry Review search P95 was ${result.p95Ms.toFixed(1)} ms; ` +
      `budget is ${REVIEW_SEARCH_P95_BUDGET_MS} ms ` +
      `(samples: ${result.durationsMs.map((value) => value.toFixed(1)).join(", ")})`,
  );
});

function reviewEntry(index: number): FormulaReviewQueueEntry {
  return {
    attachmentKey: `ATTACHMENT-${Math.floor(index / 100)}`,
    attachmentTitle: `Attachment ${Math.floor(index / 100)}`,
    candidates: [
      {
        createdAt: "2026-08-28T00:00:00.000Z",
        id: `candidate-${index}`,
        latex: `x_{${index}}`,
        source: "recognition",
      },
    ],
    comment: `needle-${index}`,
    documentCreators: ["Formula Forge"],
    documentItemKey: `DOCUMENT-${Math.floor(index / 100)}`,
    documentTitle: `Benchmark document ${Math.floor(index / 100)}`,
    documentYear: "2026",
    id: `formula-${index}`,
    imageIdentity: `sha256:image-${index}`,
    libraryID: 1,
    libraryName: "Performance fixture",
    pageIndex: index,
    pageLabel: String(index + 1),
    rect: [0, 0, 100, 100],
    resultID: `result-${index}`,
    revision: 1,
    reviews: [],
    sourceGeneration: 1,
    status: "provisional",
    updatedAt: "2026-08-28T00:00:00.000Z",
  };
}
