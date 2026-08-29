import * as assert from "node:assert/strict";
import test from "node:test";
import { FigureReaderController } from "../src/features/reader/figureReaderController";
import type { PdfReader } from "../src/platform/zotero/reader";
import type { ReaderHostAdapter } from "../src/platform/zotero/readerHostAdapter";
import type { FormulaLatexCoordinator } from "../src/services/formula/formulaLatexCoordinator";
import type { LayoutAnalyzer } from "../src/services/layout/layoutAnalyzer";
import type { FigureResultMaintenanceService } from "../src/services/results/figureResultMaintenanceService";
import type {
  FigureResultCommitEvent,
  FigureResultStore,
  StoredFigureResult,
} from "../src/services/results/figureResultStore";

test("confirms result and approved-formula counts before recycling one PDF", async () => {
  const harness = createHarness();
  const figure = createResult("figure", "figure");
  const formula = createResult("formula", "formula");

  try {
    const confirmed = await harness.internals.confirmClearResults(
      harness.reader,
      [figure, formula],
    );

    assert.equal(confirmed, "state-token-one");
    assert.deepEqual(harness.confirmations, [
      {
        args: { approved: 1, count: 2 },
        id: "formulaforge-confirm-clear-results-recycle",
      },
      {
        args: { approved: 1 },
        id: "formulaforge-confirm-recycle-approved",
      },
    ]);
    assert.equal(harness.quarantineCalls.length, 0);
  } finally {
    harness.restore();
  }
});

test("moves a confirmed PDF through maintenance with the confirmed state token", async () => {
  const harness = createHarness();
  try {
    await harness.internals.clearResults(harness.reader, "state-token-one");

    assert.deepEqual(harness.quarantineCalls, [
      [
        {
          attachmentKey: "ATTACHMENT",
          expectedStateToken: "state-token-one",
          libraryID: 4,
        },
      ],
    ]);
  } finally {
    harness.restore();
  }
});

test("Reader reloads only storage-maintenance commits for its attachment", () => {
  const harness = createHarness();
  let reloads = 0;
  harness.internals.sidebarPanels.set(harness.reader, {
    dispose: () => undefined,
    reloadResults: () => reloads++,
  });
  try {
    harness.commit?.({ attachmentKey: "ATTACHMENT", libraryID: 4 });
    harness.commit?.({
      attachmentKey: "OTHER",
      libraryID: 4,
      origin: "storage-maintenance",
    });
    harness.commit?.({
      attachmentKey: "ATTACHMENT",
      libraryID: 4,
      origin: "storage-maintenance",
    });

    assert.equal(reloads, 1);
  } finally {
    harness.restore();
  }
});

interface ReaderClearInternals {
  clearResults(reader: PdfReader, expectedStateToken: string): Promise<void>;
  confirmClearResults(
    reader: PdfReader,
    results: readonly StoredFigureResult[],
  ): Promise<string | undefined>;
  sidebarPanels: Map<PdfReader, { dispose(): void; reloadResults(): void }>;
}

function createHarness(): {
  commit?: (event: FigureResultCommitEvent) => void;
  confirmations: Array<{ args: unknown; id: string }>;
  internals: ReaderClearInternals;
  item: Zotero.Item;
  quarantineCalls: unknown[][];
  reader: PdfReader;
  restore(): void;
} {
  const previousAddon = (globalThis as { addon?: unknown }).addon;
  const previousZotero = (globalThis as { Zotero?: unknown }).Zotero;
  const confirmations: Array<{ args: unknown; id: string }> = [];
  (globalThis as { addon?: unknown }).addon = {
    data: {
      locale: {
        current: {
          formatMessagesSync: (
            messages: Array<{ args?: unknown; id: string }>,
          ) => {
            confirmations.push({
              args: messages[0].args,
              id: messages[0].id,
            });
            return [{ value: messages[0].id }];
          },
        },
      },
    },
  };
  (globalThis as { Zotero?: unknown }).Zotero = {
    logError: (error: unknown) => assert.fail(String(error)),
  };
  const item = {
    isPDFAttachment: () => true,
    key: "ATTACHMENT",
    libraryID: 4,
  } as unknown as Zotero.Item;
  const reader = { type: "pdf" } as PdfReader;
  let commit: ((event: FigureResultCommitEvent) => void) | undefined;
  const resultStore = {
    subscribeCommits: (listener: (event: FigureResultCommitEvent) => void) => {
      commit = listener;
      return () => {
        commit = undefined;
      };
    },
  } as unknown as FigureResultStore;
  const quarantineCalls: unknown[][] = [];
  const resultMaintenance = {
    commitResultRecycle: async () => assert.fail("not used"),
    prepareResultRecycle: async () => assert.fail("not used"),
    previewAttachmentQuarantine: async () => ({
      approvedFormulaCount: 1,
      bytes: 100,
      resultCount: 2,
      stateToken: "state-token-one",
    }),
    quarantineAttachments: async (targets: readonly unknown[]) => {
      quarantineCalls.push([...targets]);
      return {
        approvedFormulaCount: 1,
        bytes: 100,
        failed: [],
        operationID: "cleanup-one",
        purged: 0,
        quarantined: 1,
        requested: 1,
        skipped: 0,
      };
    },
  } as unknown as Pick<
    FigureResultMaintenanceService,
    | "commitResultRecycle"
    | "prepareResultRecycle"
    | "previewAttachmentQuarantine"
    | "quarantineAttachments"
  >;
  const controller = new FigureReaderController(
    {
      confirm: () => true,
    } as unknown as Window,
    {
      formulaLatex: {
        subscribe: () => () => undefined,
      } as unknown as FormulaLatexCoordinator,
      layoutAnalyzer: {} as LayoutAnalyzer,
      readerHost: {
        getAttachment: () => item,
        requireAttachment: () => item,
      } as unknown as ReaderHostAdapter,
      resultMaintenance,
      resultStore,
    },
  );
  return {
    get commit() {
      return commit;
    },
    confirmations,
    internals: controller as unknown as ReaderClearInternals,
    item,
    quarantineCalls,
    reader,
    restore: () => {
      controller.dispose();
      if (previousAddon === undefined) {
        delete (globalThis as { addon?: unknown }).addon;
      } else {
        (globalThis as { addon?: unknown }).addon = previousAddon;
      }
      if (previousZotero === undefined) {
        delete (globalThis as { Zotero?: unknown }).Zotero;
      } else {
        (globalThis as { Zotero?: unknown }).Zotero = previousZotero;
      }
    },
  };
}

function createResult(
  id: string,
  kind: StoredFigureResult["kind"],
): StoredFigureResult {
  return {
    comment: id,
    id,
    imageFile: `images/${id}.png`,
    imagePath: `/results/${id}.png`,
    kind,
    pageIndex: 0,
    pageLabel: "1",
    rect: [0, 0, 10, 10],
    tag: id,
  };
}
