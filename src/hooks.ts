import { config } from "../package.json";
import {
  registerPrefs,
  registerPrefsScripts,
} from "./features/preferences/preferenceScript";
import { FigureGalleryController } from "./features/gallery/figureGalleryController";
import { subscribeGalleryFormulaChanges } from "./features/gallery/galleryFormulaChangeSubscription";
import { FigureBatchController } from "./features/library/figureBatchController";
import { FigureReaderController } from "./features/reader/figureReaderController";
import { FormulaReviewController } from "./features/review/formulaReviewController";
import { LayoutAnalyzer } from "./services/layout/layoutAnalyzer";
import { FormulaLatexCoordinator } from "./services/formula/formulaLatexCoordinator";
import { FigureGalleryIndex } from "./services/results/figureGalleryIndex";
import {
  getFigureGalleryComparisonLayout,
  getFigureGalleryImageScale,
  getFigureGalleryViewMode,
  setFigureGalleryComparisonLayout,
  setFigureGalleryImageScale,
  setFigureGalleryViewMode,
} from "./services/results/figureGalleryPreferences";
import { FigureResultStore } from "./services/results/figureResultStore";
import { GalleryExportService } from "./services/results/galleryExportService";
import { FigureResultMaintenanceService } from "./services/results/figureResultMaintenanceService";
import { FormulaReviewIndex } from "./services/formula/formulaReviewIndex";
import {
  createFormulaProviderConfiguration,
  type FormulaProviderConfiguration,
} from "./services/formula/formulaProviderConfiguration";
import { FormulaProviderWorkflow } from "./services/formula/formulaProviderWorkflow";
import { parseFormulaBatchEntryID } from "./domain/formulaBatch";
import type {
  FigureGalleryAttachmentUpdate,
  FigureGalleryFormulaUpdate,
} from "./domain/figureGallery";
import type {
  ResultRecyclePlan,
  ResultRecycleTarget,
} from "./domain/figureResultMaintenance";
import type {
  FormulaLatexBatchDisclosure,
  FormulaLatexBatchProgress,
  FormulaLatexBatchSummary,
} from "./services/formula/formulaLatexCoordinator";
import { initLocale } from "./utils/locale";
import { getPref, setPref } from "./utils/prefs";

const controllers = new Map<Window, FigureReaderController>();
const galleryControllers = new Map<Window, FigureGalleryController>();
const reviewControllers = new Map<Window, FormulaReviewController>();
const reviewStatusSubscriptions = new Map<Window, () => void>();
let services: HookServices | undefined;

async function onStartup(): Promise<void> {
  await waitForZotero();
  initLocale();
  await registerPrefs();
  const {
    batchController,
    formulaLatex,
    galleryExport,
    galleryIndex,
    maintenance,
    providerConfiguration,
    resultStore,
    reviewIndex,
  } = ensureServices();
  await resultStore.recoverPendingMigrations();
  await maintenance.recoverRecycleOperations();
  await reconcileAutomaticRecognitionCredential(providerConfiguration);
  addon.api.gallery = {
    commitResultRecycle: (plan: ResultRecyclePlan, signal?: AbortSignal) =>
      maintenance.commitResultRecycle(plan, signal),
    copyImage: (entryID: string) => galleryExport.copyImage(entryID),
    copyLatex: (entryID: string) => galleryExport.copyLatex(entryID),
    copySource: (entryID: string) => galleryExport.copySource(entryID),
    exportEntries: (entryIDs: readonly string[]) =>
      galleryExport.exportEntries(entryIDs),
    getBootstrap: () => galleryIndex.getBootstrap(),
    getComparisonLayout: (libraryID: number) =>
      getFigureGalleryComparisonLayout(libraryID),
    getImageScale: () => getFigureGalleryImageScale(),
    getProviderProfiles: () => getFormulaProviderOptions(providerConfiguration),
    getViewMode: () => getFigureGalleryViewMode(),
    loadLibrary: (libraryID: number) => galleryIndex.loadLibrary(libraryID),
    openSource: (entryID: string) => galleryIndex.openSource(entryID),
    prepareResultRecycle: (
      targets: readonly ResultRecycleTarget[],
      signal?: AbortSignal,
    ) => maintenance.prepareResultRecycle(targets, signal),
    readImage: (entryID: string) => galleryIndex.readImage(entryID),
    recognizeFormulae: (
      entryIDs: readonly string[],
      profileID: string | undefined,
      onProgress: (progress: FormulaLatexBatchProgress) => void,
      signal?: AbortSignal,
      confirmRequests?: (
        disclosure: FormulaLatexBatchDisclosure,
      ) => boolean | Promise<boolean>,
    ) =>
      recognizeFormulaEntries(
        formulaLatex,
        entryIDs,
        profileID,
        onProgress,
        signal,
        confirmRequests,
      ),
    setComparisonLayout: setFigureGalleryComparisonLayout,
    setImageScale: setFigureGalleryImageScale,
    setViewMode: setFigureGalleryViewMode,
    saveImageAs: (entryID: string) => galleryExport.saveImageAs(entryID),
    subscribeFormulaLatex: (
      listener: (update: FigureGalleryFormulaUpdate) => void,
      attachmentListener?: (update: FigureGalleryAttachmentUpdate) => void,
    ) =>
      subscribeGalleryFormulaChanges(
        resultStore,
        galleryIndex,
        listener,
        (error) => Zotero.logError(error),
        attachmentListener,
      ),
  };
  addon.api.formulaReview = {
    copyCandidate: (
      entryID: string,
      candidateID: string,
      latexOverride?: string,
    ) => reviewIndex.copyCandidate(entryID, candidateID, latexOverride),
    copyImage: (entryID: string) => reviewIndex.copyImage(entryID),
    getProviderProfiles: () => getFormulaProviderOptions(providerConfiguration),
    getRequestedEntryID: () => reviewIndex.getRequestedEntryID(),
    loadQueue: () => reviewIndex.loadQueue(),
    openSource: (entryID: string) => reviewIndex.openSource(entryID),
    readImage: (entryID: string) => reviewIndex.readImage(entryID),
    recognizeFormulae: (
      targets: Parameters<
        FormulaLatexCoordinator["recognizeStoredFormulaTargets"]
      >[0],
      options?: Parameters<
        FormulaLatexCoordinator["recognizeStoredFormulaTargets"]
      >[1],
    ) => formulaLatex.recognizeStoredFormulaTargets(targets, options),
    reject: (request: Parameters<FormulaReviewIndex["reject"]>[0]) =>
      reviewIndex.reject(request),
    requestIndependentRecognition: (
      request: Parameters<
        FormulaReviewIndex["requestIndependentRecognition"]
      >[0],
    ) => reviewIndex.requestIndependentRecognition(request),
    requestModelReview: (
      request: Parameters<FormulaReviewIndex["requestModelReview"]>[0],
    ) => reviewIndex.requestModelReview(request),
    saveAndApprove: (
      request: Parameters<FormulaReviewIndex["saveAndApprove"]>[0],
    ) => reviewIndex.saveAndApprove(request),
    saveDraft: (request: Parameters<FormulaReviewIndex["saveDraft"]>[0]) =>
      reviewIndex.saveDraft(request),
    subscribeFocus: (listener: (entryID: string) => void) =>
      reviewIndex.subscribeFocus(listener),
    subscribeUpdates: (
      listener: Parameters<FormulaReviewIndex["subscribeUpdates"]>[0],
    ) => reviewIndex.subscribeUpdates(listener),
  };
  void maintenance
    .purgeExpired()
    .catch((error) =>
      Zotero.logError(
        error instanceof Error ? error : new Error(String(error)),
      ),
    );
  batchController.start();
  await onMainWindowLoad(window);
}

function getFormulaProviderOptions(
  configuration: FormulaProviderConfiguration,
): Array<{
  active: boolean;
  displayName: string;
  id: string;
  model: string;
  roles: readonly ("recognition" | "review")[];
}> {
  const activeID = configuration.profiles.getActive()?.id;
  return configuration.profiles.list().map((profile) => ({
    active: profile.id === activeID,
    displayName: profile.displayName,
    id: profile.id,
    model: profile.model,
    roles: [...profile.roles],
  }));
}

function recognizeFormulaEntries(
  coordinator: FormulaLatexCoordinator,
  entryIDs: readonly string[],
  profileID: string | undefined,
  onProgress: (progress: FormulaLatexBatchProgress) => void,
  signal?: AbortSignal,
  confirmRequests?: (
    disclosure: FormulaLatexBatchDisclosure,
  ) => boolean | Promise<boolean>,
): Promise<FormulaLatexBatchSummary> {
  const targets = entryIDs.flatMap((entryID) => {
    const target = parseFormulaBatchEntryID(entryID);
    return target ? [target] : [];
  });
  return coordinator.recognizeStoredFormulaTargets(targets, {
    confirmRequests,
    onProgress,
    profileID,
    signal,
  });
}

async function onMainWindowLoad(win: Window): Promise<void> {
  if (controllers.has(win)) return;
  const {
    formulaLatex,
    layoutAnalyzer,
    maintenance,
    resultStore,
    reviewIndex,
  } = ensureServices();
  const reviewController = new FormulaReviewController(win, (entryID) =>
    reviewIndex.requestFocus(entryID),
  );
  reviewControllers.set(win, reviewController);
  reviewController.start();
  const controller = new FigureReaderController(win, {
    formulaLatex,
    layoutAnalyzer,
    openFormulaReview: (entryID) => reviewController.open(entryID),
    resultMaintenance: maintenance,
    resultStore,
  });
  controllers.set(win, controller);
  controller.start();
  reviewStatusSubscriptions.set(
    win,
    reviewIndex.subscribeUpdates((event) => {
      const source =
        event.kind === "upsert"
          ? event.entry
          : parseFormulaReviewEventSource(event.entryID);
      if (source) {
        controller.refreshFormulaReviewStatus(
          source.libraryID,
          source.attachmentKey,
        );
      }
    }),
  );
  const galleryController = new FigureGalleryController(win);
  galleryControllers.set(win, galleryController);
  galleryController.start();
}

async function onMainWindowUnload(win: Window): Promise<void> {
  reviewStatusSubscriptions.get(win)?.();
  reviewStatusSubscriptions.delete(win);
  const controller = controllers.get(win);
  if (controller) {
    controllers.delete(win);
    controller.dispose();
  }
  const galleryController = galleryControllers.get(win);
  if (galleryController) {
    galleryControllers.delete(win);
    galleryController.dispose();
  }
  const reviewController = reviewControllers.get(win);
  if (reviewController) {
    reviewControllers.delete(win);
    reviewController.dispose();
  }
}

async function onShutdown(): Promise<void> {
  const initialized = services;
  initialized?.batchController.dispose();
  for (const unsubscribe of reviewStatusSubscriptions.values()) unsubscribe();
  reviewStatusSubscriptions.clear();
  for (const controller of [...controllers.values()].reverse()) {
    controller.dispose();
  }
  controllers.clear();
  for (const controller of [...galleryControllers.values()].reverse()) {
    controller.dispose();
  }
  galleryControllers.clear();
  for (const controller of [...reviewControllers.values()].reverse()) {
    controller.dispose();
  }
  reviewControllers.clear();
  delete addon.api.gallery;
  delete addon.api.formulaReview;
  initialized?.formulaLatex.dispose();
  initialized?.reviewIndex.dispose();
  initialized?.layoutAnalyzer.dispose();
  services = undefined;
  ztoolkit.unregisterAll();
  addon.data.dialog?.window?.close();
  addon.data.alive = false;
  delete (Zotero as typeof Zotero & Record<string, unknown>)[
    config.addonInstance
  ];
}

async function onPrefsEvent(
  type: string,
  data: { window: Window },
): Promise<void> {
  if (type === "load") {
    const { formulaLatex, maintenance, providerConfiguration } =
      ensureServices();
    registerPrefsScripts(data.window, {
      formulaProviderConfiguration: providerConfiguration,
      openGallery: openFigureGallery,
      storageMaintenance: maintenance,
      recognizeExistingFormulae: (onProgress, signal, confirmRequests) =>
        formulaLatex.recognizeStoredFormulae(
          onProgress,
          signal,
          confirmRequests,
        ),
    });
  }
}

function openFigureGallery(): void {
  const mainWindow = Zotero.getMainWindow();
  if (!mainWindow) return;
  const controller = galleryControllers.get(mainWindow);
  if (!controller) return;
  controller.open();
  mainWindow.focus();
}

interface HookServices {
  batchController: FigureBatchController;
  formulaLatex: FormulaLatexCoordinator;
  galleryExport: GalleryExportService;
  galleryIndex: FigureGalleryIndex;
  maintenance: FigureResultMaintenanceService;
  reviewIndex: FormulaReviewIndex;
  layoutAnalyzer: LayoutAnalyzer;
  providerConfiguration: FormulaProviderConfiguration;
  providerWorkflow: FormulaProviderWorkflow;
  resultStore: FigureResultStore;
}

function ensureServices(): HookServices {
  if (services) return services;
  const resultStore = new FigureResultStore();
  const providerConfiguration = createFormulaProviderConfiguration();
  const providerWorkflow = new FormulaProviderWorkflow(
    resultStore,
    providerConfiguration,
  );
  const galleryIndex = new FigureGalleryIndex(resultStore);
  const galleryExport = new GalleryExportService(resultStore);
  const maintenance = new FigureResultMaintenanceService({
    onAttachmentChange: (target) => resultStore.publishAttachmentChange(target),
  });
  const layoutAnalyzer = new LayoutAnalyzer(resultStore);
  const formulaLatex = new FormulaLatexCoordinator(resultStore, {
    isAutoRecognitionEnabled: () =>
      isConfiguredAutoRecognitionEnabled(providerConfiguration),
    providerWorkflow,
    resolveRecognitionProfileID: (requested) =>
      requested ?? providerConfiguration.profiles.getActive()?.id,
  });
  const reviewIndex = new FormulaReviewIndex(
    resultStore,
    undefined,
    providerWorkflow,
    formulaLatex,
  );
  const batchController = new FigureBatchController(
    layoutAnalyzer,
    resultStore,
    formulaLatex,
  );
  services = {
    batchController,
    formulaLatex,
    galleryExport,
    galleryIndex,
    maintenance,
    layoutAnalyzer,
    providerConfiguration,
    providerWorkflow,
    resultStore,
    reviewIndex,
  };
  return services;
}

function parseFormulaReviewEventSource(
  entryID: string,
): { attachmentKey: string; libraryID: number } | undefined {
  const match = /^(\d+):([^:]+):/.exec(entryID);
  if (!match) return undefined;
  return { attachmentKey: match[2], libraryID: Number(match[1]) };
}

function isConfiguredAutoRecognitionEnabled(
  configuration: FormulaProviderConfiguration,
): boolean {
  const active = configuration.profiles.getActive();
  return (
    getPref("autoRecognizeFormula") === true &&
    Boolean(active) &&
    configuration.profiles.getValidatedProfileID() === active?.id
  );
}

async function reconcileAutomaticRecognitionCredential(
  configuration: FormulaProviderConfiguration,
): Promise<void> {
  if (getPref("autoRecognizeFormula") !== true) return;
  const active = configuration.profiles.getActive();
  if (
    !active ||
    configuration.profiles.getValidatedProfileID() !== active.id ||
    (await configuration.credentials.getPersistence(active.credentialRef)) ===
      undefined
  ) {
    configuration.profiles.setValidated(undefined);
    setPref("autoRecognizeFormula", false);
  }
}

async function waitForZotero(): Promise<void> {
  await Promise.all([
    Zotero.initializationPromise,
    Zotero.unlockPromise,
    Zotero.uiReadyPromise,
  ]);
}

export default {
  onStartup,
  onShutdown,
  onMainWindowLoad,
  onMainWindowUnload,
  onPrefsEvent,
};
