import * as assert from "node:assert/strict";
import test from "node:test";
import type { FormulaCase } from "../src/domain/formulaCases";
import { FigureReaderController } from "../src/features/reader/figureReaderController";
import type { PdfReader } from "../src/platform/zotero/reader";
import type { ReaderHostAdapter } from "../src/platform/zotero/readerHostAdapter";
import type { FormulaLatexCoordinator } from "../src/services/formula/formulaLatexCoordinator";
import type { LayoutAnalyzer } from "../src/services/layout/layoutAnalyzer";
import {
  FigureResultFormulaCaseRevisionConflictError,
  type FigureResultRemoveOptions,
  FigureResultStore,
  type StoredFigureResult,
} from "../src/services/results/figureResultStore";

interface FigureReaderRemovalDiagnostics {
  removeResult(reader: PdfReader, result: StoredFigureResult): Promise<void>;
}

test("cancelling permanent removal performs no result writes", async () => {
  const harness = createRemovalHarness([false], approvedFormulaCase());
  try {
    await harness.diagnostics.removeResult(harness.reader, formulaResult());

    assert.deepEqual(harness.confirmations, [
      "formulaforge-confirm-remove-one",
    ]);
    assert.equal(harness.formulaCaseReads(), 0);
    assert.equal(harness.resultRemovals(), 0);
  } finally {
    harness.restore();
  }
});

test("cancelling the extra approved-formula warning performs no result writes", async () => {
  const harness = createRemovalHarness([true, false], approvedFormulaCase());
  try {
    await harness.diagnostics.removeResult(harness.reader, formulaResult());

    assert.deepEqual(harness.confirmations, [
      "formulaforge-confirm-remove-one",
      "formulaforge-confirm-remove-approved-formula",
    ]);
    assert.equal(harness.formulaCaseReads(), 1);
    assert.equal(harness.resultRemovals(), 0);
  } finally {
    harness.restore();
  }
});

test("an approved formula is removed only after both confirmations", async () => {
  const harness = createRemovalHarness([true, true], approvedFormulaCase());
  try {
    await harness.diagnostics.removeResult(harness.reader, formulaResult());

    assert.deepEqual(harness.confirmations, [
      "formulaforge-confirm-remove-one",
      "formulaforge-confirm-remove-approved-formula",
    ]);
    assert.equal(harness.formulaCaseReads(), 1);
    assert.equal(harness.resultRemovals(), 1);
    assert.deepEqual(harness.removeAttempts(), [
      { expectedFormulaCaseRevision: 2 },
    ]);
  } finally {
    harness.restore();
  }
});

test("figures and tables need only the permanent-removal confirmation", async () => {
  for (const kind of ["figure", "table"] as const) {
    const harness = createRemovalHarness([true], approvedFormulaCase());
    try {
      await harness.diagnostics.removeResult(
        harness.reader,
        nonFormulaResult(kind),
      );

      assert.deepEqual(harness.confirmations, [
        "formulaforge-confirm-remove-one",
      ]);
      assert.equal(harness.formulaCaseReads(), 0);
      assert.equal(harness.resultRemovals(), 1);
      assert.deepEqual(harness.removeAttempts(), [undefined]);
    } finally {
      harness.restore();
    }
  }
});

test("a formula-case read failure aborts removal without writes", async () => {
  const failure = new Error("case read failed");
  const harness = createRemovalHarness([true], failure);
  try {
    await assert.rejects(
      harness.diagnostics.removeResult(harness.reader, formulaResult()),
      /case read failed/,
    );

    assert.deepEqual(harness.confirmations, [
      "formulaforge-confirm-remove-one",
    ]);
    assert.equal(harness.formulaCaseReads(), 1);
    assert.equal(harness.resultRemovals(), 0);
  } finally {
    harness.restore();
  }
});

test("an untracked formula guards removal with a null case revision", async () => {
  const harness = createRemovalHarness([true], undefined);
  try {
    await harness.diagnostics.removeResult(harness.reader, formulaResult());

    assert.equal(harness.formulaCaseReads(), 1);
    assert.equal(harness.resultRemovals(), 1);
    assert.deepEqual(harness.removeAttempts(), [
      { expectedFormulaCaseRevision: null },
    ]);
  } finally {
    harness.restore();
  }
});

test("an approval revision race reports the conflict and refreshes without deleting", async () => {
  const conflict = new FigureResultFormulaCaseRevisionConflictError(
    "formula-1",
    2,
    3,
  );
  const harness = createRemovalHarness(
    [true, true],
    approvedFormulaCase(),
    conflict,
  );
  try {
    await harness.diagnostics.removeResult(harness.reader, formulaResult());

    assert.equal(harness.formulaCaseReads(), 1);
    assert.equal(harness.resultRemovals(), 0);
    assert.deepEqual(harness.alerts, [
      "formulaforge-error-remove-stale-formula",
    ]);
    assert.equal(harness.reloads(), 1);
    assert.deepEqual(harness.removeAttempts(), [
      { expectedFormulaCaseRevision: 2 },
    ]);
  } finally {
    harness.restore();
  }
});

function createRemovalHarness(
  answers: boolean[],
  formulaCase: Error | FormulaCase | undefined,
  removeFailure?: Error,
): {
  alerts: string[];
  confirmations: string[];
  diagnostics: FigureReaderRemovalDiagnostics;
  formulaCaseReads(): number;
  reader: PdfReader;
  removeAttempts(): Array<FigureResultRemoveOptions | undefined>;
  reloads(): number;
  restore(): void;
  resultRemovals(): number;
} {
  const previousAddon = (globalThis as { addon?: unknown }).addon;
  (globalThis as { addon?: unknown }).addon = {
    data: {
      locale: {
        current: {
          formatMessagesSync: ([{ id }]: Array<{ id: string }>) => [
            { value: id },
          ],
        },
      },
    },
  };

  const alerts: string[] = [];
  const confirmations: string[] = [];
  const pendingAnswers = [...answers];
  const win = {
    alert: (message: string) => alerts.push(message),
    cancelIdleCallback: () => undefined,
    clearTimeout: () => undefined,
    confirm: (message: string) => {
      confirmations.push(message);
      const answer = pendingAnswers.shift();
      assert.notEqual(answer, undefined, "unexpected confirmation prompt");
      return answer;
    },
  } as unknown as Window;
  const attachment = {
    getAnnotations: () => [],
    isPDFAttachment: () => true,
    key: "ATTACHMENT",
    libraryID: 1,
  } as unknown as Zotero.Item;
  const reader = { type: "pdf" } as PdfReader;
  const readerHost = {
    requireAttachment: () => attachment,
  } as unknown as ReaderHostAdapter;
  let formulaCaseReadCount = 0;
  let resultRemovalCount = 0;
  const removeAttempts: Array<FigureResultRemoveOptions | undefined> = [];
  const resultStore = {
    readFormulaCase: async () => {
      formulaCaseReadCount++;
      if (formulaCase instanceof Error) throw formulaCase;
      return formulaCase;
    },
    remove: async (
      _item: Zotero.Item,
      _resultID: string,
      options?: FigureResultRemoveOptions,
    ) => {
      removeAttempts.push(options);
      if (removeFailure) throw removeFailure;
      resultRemovalCount++;
      return undefined;
    },
  } as unknown as FigureResultStore;
  const formulaLatex = {
    subscribe: () => () => undefined,
  } as unknown as FormulaLatexCoordinator;
  const layoutAnalyzer = {} as LayoutAnalyzer;
  const controller = new FigureReaderController(win, {
    formulaLatex,
    layoutAnalyzer,
    readerHost,
    resultStore,
  });
  let reloadCount = 0;
  (
    controller as unknown as {
      sidebarPanels: Map<PdfReader, { dispose(): void; reloadResults(): void }>;
    }
  ).sidebarPanels.set(reader, {
    dispose: () => undefined,
    reloadResults: () => reloadCount++,
  });

  return {
    alerts,
    confirmations,
    diagnostics: controller as unknown as FigureReaderRemovalDiagnostics,
    formulaCaseReads: () => formulaCaseReadCount,
    reader,
    removeAttempts: () => removeAttempts,
    reloads: () => reloadCount,
    restore: () => {
      controller.dispose();
      if (previousAddon === undefined) {
        delete (globalThis as { addon?: unknown }).addon;
      } else {
        (globalThis as { addon?: unknown }).addon = previousAddon;
      }
    },
    resultRemovals: () => resultRemovalCount,
  };
}

function formulaResult(): StoredFigureResult {
  return {
    comment: "Formula 1",
    id: "formula-1",
    imageFile: "images/formula-1.png",
    imagePath: "C:/data/formula-1.png",
    kind: "formula",
    pageIndex: 0,
    pageLabel: "1",
    rect: [0, 0, 1, 1],
    tag: "Formula 1",
  };
}

function nonFormulaResult(kind: "figure" | "table"): StoredFigureResult {
  return {
    ...formulaResult(),
    comment: `${kind} 1`,
    id: `${kind}-1`,
    imageFile: `images/${kind}-1.png`,
    imagePath: `C:/data/${kind}-1.png`,
    kind,
    tag: `${kind} 1`,
  };
}

function approvedFormulaCase(): FormulaCase {
  const candidate = {
    createdAt: "2026-08-29T00:00:00.000Z",
    id: "candidate-1",
    imageIdentity: "image-1",
    latex: "x",
    normalizedHash: "hash-1",
    source: "human-edit" as const,
  };
  return {
    candidates: [candidate],
    createdAt: candidate.createdAt,
    imageIdentity: candidate.imageIdentity,
    resultId: "formula-1",
    revision: 2,
    reviews: [
      {
        candidateId: candidate.id,
        createdAt: candidate.createdAt,
        decision: "accept",
        id: "review-1",
        kind: "human",
      },
    ],
    runs: [],
    schemaVersion: 1,
    selectedCandidateId: candidate.id,
    status: "approved",
    updatedAt: candidate.createdAt,
  };
}
