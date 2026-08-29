import * as assert from "node:assert/strict";
import test from "node:test";
import type {
  ResultRecycleCommitReport,
  ResultRecyclePlan,
} from "../src/domain/figureResultMaintenance";
import { FigureReaderController } from "../src/features/reader/figureReaderController";
import type { PdfReader } from "../src/platform/zotero/reader";
import type { ReaderHostAdapter } from "../src/platform/zotero/readerHostAdapter";
import type { FormulaLatexCoordinator } from "../src/services/formula/formulaLatexCoordinator";
import type { LayoutAnalyzer } from "../src/services/layout/layoutAnalyzer";
import type { FigureResultMaintenanceService } from "../src/services/results/figureResultMaintenanceService";
import type {
  FigureResultStore,
  StoredFigureResult,
} from "../src/services/results/figureResultStore";

interface FigureReaderRemovalDiagnostics {
  removeResult(reader: PdfReader, result: StoredFigureResult): Promise<void>;
}

test("cancelling single-result recycle leaves the result untouched", async () => {
  const harness = createRemovalHarness([false], recyclePlan(0));
  try {
    await harness.diagnostics.removeResult(harness.reader, figureResult());

    assert.deepEqual(harness.confirmations, [
      "formulaforge-confirm-recycle-results",
    ]);
    assert.equal(harness.prepares.length, 1);
    assert.equal(harness.commits.length, 0);
    assert.equal(harness.reloads(), 0);
  } finally {
    harness.restore();
  }
});

test("approved result recycle requires a second confirmation", async () => {
  const harness = createRemovalHarness([true, false], recyclePlan(1));
  try {
    await harness.diagnostics.removeResult(harness.reader, formulaResult());

    assert.deepEqual(harness.confirmations, [
      "formulaforge-confirm-recycle-results",
      "formulaforge-confirm-recycle-approved",
    ]);
    assert.equal(harness.commits.length, 0);
  } finally {
    harness.restore();
  }
});

test("confirmed Reader recycle commits the prepared target and keeps annotation mirrors", async () => {
  const plan = recyclePlan(1);
  const harness = createRemovalHarness([true, true], plan);
  try {
    await harness.diagnostics.removeResult(harness.reader, formulaResult());

    assert.deepEqual(harness.prepares, [
      [
        {
          attachmentKey: "ATTACHMENT",
          libraryID: 1,
          resultID: "formula-1",
        },
      ],
    ]);
    assert.deepEqual(harness.commits, [plan]);
    assert.equal(harness.reloads(), 1);
    assert.deepEqual(harness.alerts, []);
    assert.deepEqual(harness.confirmationRequests[0]?.args, {
      approved: 1,
      count: 1,
      hidden: 0,
    });
  } finally {
    harness.restore();
  }
});

test("a stale Reader recycle reloads current results without claiming success", async () => {
  const harness = createRemovalHarness([true], recyclePlan(0), {
    failed: [
      {
        attachmentKey: "ATTACHMENT",
        error: "changed",
        id: "1/ATTACHMENT",
        libraryID: 1,
        reason: "attachment-state-changed" as const,
        resultIDs: ["figure-1"],
      },
    ],
    movedResultIDs: [],
    warnings: [],
  });
  try {
    await harness.diagnostics.removeResult(harness.reader, figureResult());

    assert.deepEqual(harness.alerts, [
      "formulaforge-error-recycle-results-changed",
    ]);
    assert.equal(harness.reloads(), 1);
  } finally {
    harness.restore();
  }
});

function createRemovalHarness(
  answers: boolean[],
  plan: ResultRecyclePlan,
  report: ResultRecycleCommitReport = {
    failed: [],
    movedResultIDs: [plan.targets[0]!.resultID],
    operationID: "result-operation",
    warnings: [],
  },
): {
  alerts: string[];
  commits: ResultRecyclePlan[];
  confirmationRequests: Array<{ args?: Record<string, unknown>; id: string }>;
  confirmations: string[];
  diagnostics: FigureReaderRemovalDiagnostics;
  prepares: Array<
    Array<{ attachmentKey: string; libraryID: number; resultID: string }>
  >;
  reader: PdfReader;
  reloads(): number;
  restore(): void;
} {
  const previousAddon = (globalThis as { addon?: unknown }).addon;
  const confirmationRequests: Array<{
    args?: Record<string, unknown>;
    id: string;
  }> = [];
  (globalThis as { addon?: unknown }).addon = {
    data: {
      locale: {
        current: {
          formatMessagesSync: ([request]: Array<{
            args?: Record<string, unknown>;
            id: string;
          }>) => {
            confirmationRequests.push(request);
            return [{ value: request.id }];
          },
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
  const prepares: Array<
    Array<{ attachmentKey: string; libraryID: number; resultID: string }>
  > = [];
  const commits: ResultRecyclePlan[] = [];
  const resultMaintenance = {
    commitResultRecycle: async (candidate: ResultRecyclePlan) => {
      commits.push(candidate);
      return report;
    },
    prepareResultRecycle: async (
      targets: Array<{
        attachmentKey: string;
        libraryID: number;
        resultID: string;
      }>,
    ) => {
      prepares.push(targets);
      return plan;
    },
  } as unknown as FigureResultMaintenanceService;
  const formulaLatex = {
    subscribe: () => () => undefined,
  } as unknown as FormulaLatexCoordinator;
  const controller = new FigureReaderController(win, {
    formulaLatex,
    layoutAnalyzer: {} as LayoutAnalyzer,
    readerHost,
    resultMaintenance,
    resultStore: {} as FigureResultStore,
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
    commits,
    confirmationRequests,
    confirmations,
    diagnostics: controller as unknown as FigureReaderRemovalDiagnostics,
    prepares,
    reader,
    reloads: () => reloadCount,
    restore: () => {
      controller.dispose();
      if (previousAddon === undefined) {
        delete (globalThis as { addon?: unknown }).addon;
      } else {
        (globalThis as { addon?: unknown }).addon = previousAddon;
      }
    },
  };
}

function recyclePlan(approvedFormulaCount: number): ResultRecyclePlan {
  return {
    approvedFormulaCount,
    bytes: 128,
    expiresAt: "2026-09-28T00:00:00.000Z",
    resultCount: 1,
    targets: [
      {
        attachmentKey: "ATTACHMENT",
        libraryID: 1,
        resultID: approvedFormulaCount ? "formula-1" : "figure-1",
        stateToken: "state-token",
      },
    ],
  };
}

function formulaResult(): StoredFigureResult {
  return {
    ...figureResult(),
    comment: "Formula 1",
    id: "formula-1",
    imageFile: "images/formula-1.png",
    imagePath: "C:/data/formula-1.png",
    kind: "formula",
    tag: "Formula 1",
  };
}

function figureResult(): StoredFigureResult {
  return {
    comment: "Figure 1",
    id: "figure-1",
    imageFile: "images/figure-1.png",
    imagePath: "C:/data/figure-1.png",
    kind: "figure",
    pageIndex: 0,
    pageLabel: "1",
    rect: [0, 0, 1, 1],
    tag: "Figure 1",
  };
}
