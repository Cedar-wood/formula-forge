import * as assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import test from "node:test";

const hooksSource = readFileSync("src/hooks.ts", "utf8");
const controllerSource = readFileSync(
  "src/features/reader/figureReaderController.ts",
  "utf8",
);

test("shares one analyzer across main windows and disposes it at shutdown", () => {
  assert.match(hooksSource, /const resultStore = new FigureResultStore\(\)/);
  assert.match(
    hooksSource,
    /const layoutAnalyzer = new LayoutAnalyzer\(resultStore\)/,
  );
  assert.match(
    hooksSource,
    /new FigureResultMaintenanceService\(\{\s*onAttachmentChange: \(target\) =>\s*resultStore\.publishAttachmentChange\(target\),/,
  );
  assert.match(
    hooksSource,
    /new FigureReaderController\(win, \{\s*formulaLatex,\s*layoutAnalyzer,\s*openFormulaReview:[\s\S]*?\s*resultMaintenance: maintenance,\s*resultStore,/,
  );
  assert.match(hooksSource, /layoutAnalyzer\.dispose\(\)/);
  assert.match(
    hooksSource,
    /new FigureBatchController\(\s*layoutAnalyzer,\s*resultStore,\s*formulaLatex,/,
  );
  assert.match(hooksSource, /batchController\.start\(\)/);
  assert.match(hooksSource, /batchController\.dispose\(\)/);
  assert.match(hooksSource, /formulaLatex\.dispose\(\)/);
  assert.match(
    hooksSource,
    /recognizeExistingFormulae: \(onProgress, signal, confirmRequests\) =>\s*formulaLatex\.recognizeStoredFormulae\(\s*onProgress,\s*signal,\s*confirmRequests,/,
  );
  assert.match(controllerSource, /if \(this\.ownsLayoutAnalyzer\)/);
  assert.match(
    hooksSource,
    /const galleryControllers = new Map<Window, FigureGalleryController>/,
  );
  assert.match(
    hooksSource,
    /galleryControllers\.set\(win, galleryController\)/,
  );
  assert.match(hooksSource, /galleryControllers\.clear\(\)/);
  assert.match(
    controllerSource,
    /readerDocuments = new Map<[\s\S]*ReaderDocumentRegistration/,
  );
  assert.match(
    controllerSource,
    /addEventListener\("pagehide", handlePageHide, \{\s*once: true,/,
  );
  assert.match(
    controllerSource,
    /this\.activeAnalyses\.get\(reader\)\?\.abort/,
  );
  assert.match(controllerSource, /this\.sidebarPanels\.delete\(reader\)/);
  assert.match(
    controllerSource,
    /if \(isCancellationError\(error\)\) throw error/,
  );
  assert.doesNotMatch(controllerSource, /_readers|_iframeWindow/);
  assert.match(
    controllerSource,
    /if \(!this\.readerToolbarRegistration\.active\)[\s\S]*return;/,
  );
  assert.match(controllerSource, /this\.attachReaderSafely\(reader, doc\)/);
});

test("defers browser-global-dependent services until after sandbox bootstrap", () => {
  const moduleInitialization = hooksSource.slice(
    0,
    hooksSource.indexOf("async function onStartup"),
  );
  assert.doesNotMatch(moduleInitialization, /new LayoutAnalyzer/);
  assert.doesNotMatch(moduleInitialization, /new FormulaLatexCoordinator/);
  assert.match(hooksSource, /function ensureServices\(\): HookServices/);
});

test("recovers migrations and recycle operations before exposing UI APIs", () => {
  const migrationRecovery = hooksSource.indexOf(
    "await resultStore.recoverPendingMigrations()",
  );
  const recycleRecovery = hooksSource.indexOf(
    "await maintenance.recoverRecycleOperations()",
  );
  const galleryApi = hooksSource.indexOf("addon.api.gallery = {");
  const expiredPurge = hooksSource.indexOf(
    "void maintenance\n    .purgeExpired()",
  );

  assert.ok(migrationRecovery >= 0);
  assert.ok(recycleRecovery > migrationRecovery);
  assert.ok(galleryApi > recycleRecovery);
  assert.ok(expiredPurge > galleryApi);
});
