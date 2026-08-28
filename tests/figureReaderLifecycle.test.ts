import * as assert from "node:assert/strict";
import test from "node:test";
import type { PdfReader } from "../src/platform/zotero/reader";
import type { ReaderHostAdapter } from "../src/platform/zotero/readerHostAdapter";
import type { FormulaLatexCoordinator } from "../src/services/formula/formulaLatexCoordinator";
import type { LayoutAnalyzer } from "../src/services/layout/layoutAnalyzer";
import type { FigureResultStore } from "../src/services/results/figureResultStore";
import { FigureReaderController } from "../src/features/reader/figureReaderController";
import { OperationCancelledError } from "../src/utils/cancellation";

interface FigureReaderControllerDiagnostics {
  activeAnalyses: Map<PdfReader, AbortController>;
  hydrateTimeoutID?: number;
  prewarmIdleID?: number;
  prewarmTimeoutID?: number;
  readerDocuments: Map<PdfReader, unknown>;
  runAnalysis(reader: PdfReader): Promise<void>;
  sidebarPanels: Map<PdfReader, unknown>;
}

test("returns Reader listeners, timers, and active analysis tasks to baseline after 20 lifecycle cycles", async () => {
  const previousZotero = (globalThis as { Zotero?: unknown }).Zotero;
  (globalThis as { Zotero?: unknown }).Zotero = {
    Prefs: { get: () => false },
    logError: (error: unknown) => assert.fail(String(error)),
  };

  const timers = new Map<number, () => void>();
  const idleCallbacks = new Map<number, () => void>();
  let nextTimerID = 1;
  let listenerCount = 0;
  let maximumListenerCount = 0;
  let formulaSubscriptionCount = 0;
  let maximumFormulaSubscriptionCount = 0;
  const win = {
    AbortController,
    cancelIdleCallback: (id: number) => idleCallbacks.delete(id),
    clearTimeout: (id: number | undefined) => {
      if (id !== undefined) timers.delete(id);
    },
    requestIdleCallback: (callback: () => void) => {
      const id = nextTimerID++;
      idleCallbacks.set(id, callback);
      return id;
    },
    setTimeout: (callback: () => void) => {
      const id = nextTimerID++;
      timers.set(id, callback);
      return id;
    },
  } as unknown as Window;
  const item = {
    isPDFAttachment: () => true,
    key: "ATTACHMENT",
    libraryID: 1,
  } as unknown as Zotero.Item;
  const reader = { type: "pdf" } as PdfReader;
  const readerHost = {
    getAttachment: () => item,
    probeExistingPdfReaderDocuments: () => ({
      available: true,
      readers: [{ document: undefined, reader }],
    }),
    registerToolbarListener: () => {
      let active = true;
      listenerCount++;
      maximumListenerCount = Math.max(maximumListenerCount, listenerCount);
      return {
        get active() {
          return active;
        },
        dispose: () => {
          if (active) {
            active = false;
            listenerCount--;
          }
          return undefined;
        },
      };
    },
  } as unknown as ReaderHostAdapter;
  const formulaLatex = {
    dispose: () => assert.fail("a shared formula coordinator was disposed"),
    recognizeAttachment: () => {},
    subscribe: () => {
      let active = true;
      formulaSubscriptionCount++;
      maximumFormulaSubscriptionCount = Math.max(
        maximumFormulaSubscriptionCount,
        formulaSubscriptionCount,
      );
      return () => {
        if (!active) return;
        active = false;
        formulaSubscriptionCount--;
      };
    },
  } as unknown as FormulaLatexCoordinator;
  const layoutAnalyzer = {
    analyzeAttachment: async (
      _attachment: Zotero.Item,
      _progress: unknown,
      options: { signal: AbortSignal },
    ) =>
      await new Promise<never>((_resolve, reject) => {
        const abort = () => reject(new OperationCancelledError());
        if (options.signal.aborted) abort();
        else options.signal.addEventListener("abort", abort, { once: true });
      }),
    dispose: () => assert.fail("a shared analyzer was disposed"),
    prewarm: async () => {},
  } as unknown as LayoutAnalyzer;
  const resultStore = {} as FigureResultStore;

  try {
    for (let cycle = 0; cycle < 20; cycle++) {
      const controller = new FigureReaderController(win, {
        formulaLatex,
        layoutAnalyzer,
        readerHost,
        resultStore,
      });
      const diagnostics =
        controller as unknown as FigureReaderControllerDiagnostics;

      controller.start();
      assert.equal(listenerCount, 1, `cycle ${cycle + 1} listener baseline`);
      assert.equal(timers.size, 1, `cycle ${cycle + 1} hydrate timer`);
      const analysis = diagnostics.runAnalysis(reader);
      assert.equal(
        diagnostics.activeAnalyses.size,
        1,
        `cycle ${cycle + 1} active analysis`,
      );

      controller.dispose();
      assert.equal(listenerCount, 0, `cycle ${cycle + 1} listener cleanup`);
      assert.equal(timers.size, 0, `cycle ${cycle + 1} timer cleanup`);
      assert.equal(idleCallbacks.size, 0, `cycle ${cycle + 1} idle cleanup`);
      assert.equal(
        diagnostics.activeAnalyses.size,
        0,
        `cycle ${cycle + 1} active analysis cleanup`,
      );
      assert.equal(diagnostics.readerDocuments.size, 0);
      assert.equal(diagnostics.sidebarPanels.size, 0);
      assert.equal(diagnostics.hydrateTimeoutID, undefined);
      assert.equal(diagnostics.prewarmIdleID, undefined);
      assert.equal(diagnostics.prewarmTimeoutID, undefined);
      await analysis;
      assert.equal(formulaSubscriptionCount, 0);
    }

    assert.equal(maximumListenerCount, 1);
    assert.equal(maximumFormulaSubscriptionCount, 1);
  } finally {
    if (previousZotero === undefined) {
      delete (globalThis as { Zotero?: unknown }).Zotero;
    } else {
      (globalThis as { Zotero?: unknown }).Zotero = previousZotero;
    }
  }
});

test("retries start after an inactive Reader toolbar registration", () => {
  const previousZotero = (globalThis as { Zotero?: unknown }).Zotero;
  const errors: Error[] = [];
  (globalThis as { Zotero?: unknown }).Zotero = {
    Prefs: { get: () => false },
    logError: (error: Error) => errors.push(error),
  };
  let registrations = 0;
  let inactiveDisposals = 0;
  let activeDisposals = 0;
  const readerHost = {
    probeExistingPdfReaderDocuments: () => ({
      available: true,
      readers: [],
    }),
    registerToolbarListener: () => {
      registrations++;
      if (registrations === 1) {
        return {
          active: false,
          dispose: () => {
            inactiveDisposals++;
            return undefined;
          },
          error: new Error("temporarily unavailable"),
        };
      }
      let active = true;
      return {
        get active() {
          return active;
        },
        dispose: () => {
          if (active) {
            active = false;
            activeDisposals++;
          }
          return undefined;
        },
      };
    },
  } as unknown as ReaderHostAdapter;
  const formulaLatex = {
    subscribe: () => () => undefined,
  } as unknown as FormulaLatexCoordinator;
  const layoutAnalyzer = {
    dispose: () => undefined,
    prewarm: async () => undefined,
  } as unknown as LayoutAnalyzer;
  const win = {
    clearTimeout: () => undefined,
    setTimeout: () => 1,
  } as unknown as Window;
  const controller = new FigureReaderController(win, {
    formulaLatex,
    layoutAnalyzer,
    readerHost,
    resultStore: {} as FigureResultStore,
  });

  try {
    controller.start();
    controller.start();

    assert.equal(registrations, 2);
    assert.equal(inactiveDisposals, 1);
    assert.equal(errors[0]?.message, "temporarily unavailable");
  } finally {
    controller.dispose();
    assert.equal(activeDisposals, 1);
    if (previousZotero === undefined) {
      delete (globalThis as { Zotero?: unknown }).Zotero;
    } else {
      (globalThis as { Zotero?: unknown }).Zotero = previousZotero;
    }
  }
});
