import type { ProgressWindowHelper } from "zotero-plugin-toolkit";
import { config } from "../../../package.json";
import type { DuplicateMode } from "../../domain/figureResults";
import {
  isFormulaCaseHumanApproved,
  type FormulaCaseStatus,
} from "../../domain/formulaCases";
import {
  updateGeneratedAnnotationCommentForCandidate,
  updateGeneratedAnnotationPositionForCandidate,
} from "../../platform/zotero/annotations";
import {
  copyReaderAnnotationImage,
  navigateToReaderAnnotation,
  saveReaderAnnotationImage,
} from "../../platform/zotero/readerAnnotations";
import { getReaderImageCropDataURL } from "../../platform/zotero/readerImageRenderer";
import type { PdfReader } from "../../platform/zotero/reader";
import {
  readerHostAdapter,
  type ReaderHostAdapter,
  type ReaderToolbarRegistration,
} from "../../platform/zotero/readerHostAdapter";
import { FigureOutputService } from "../../services/figureOutputService";
import {
  FormulaLatexCoordinator,
  type FormulaLatexEditSnapshot,
  type FormulaLatexUpdate,
} from "../../services/formula/formulaLatexCoordinator";
import { FormulaLatexServiceError } from "../../services/formula/formulaLatexService";
import { LayoutAnalyzer } from "../../services/layout/layoutAnalyzer";
import {
  FigureResultStore,
  type FigureResultCommitEvent,
  type StoredFigureResult,
} from "../../services/results/figureResultStore";
import { FigureResultMaintenanceService } from "../../services/results/figureResultMaintenanceService";
import { isCancellationError } from "../../utils/cancellation";
import { bytesToDataURL } from "../../utils/dataURL";
import { getString } from "../../utils/locale";
import { getPref } from "../../utils/prefs";
import { FigureSidebarPanel } from "./figureSidebarPanel";

interface ReaderDocumentRegistration {
  document: Document;
  handlePageHide(): void;
}

const pendingReaderToolbarCleanups = new Set<ReaderToolbarRegistration>();

export class FigureReaderController {
  private readonly activeAnalyses = new Map<PdfReader, AbortController>();
  private disposed = false;
  private hydrateTimeoutID?: number;
  private prewarmIdleID?: number;
  private prewarmScheduled = false;
  private prewarmTimeoutID?: number;
  private readonly resultStore: FigureResultStore;
  private readonly layoutAnalyzer: LayoutAnalyzer;
  private readonly outputService: FigureOutputService;
  private readonly openFormulaReview?: (entryID: string) => void;
  private readonly readerHost: ReaderHostAdapter;
  private readonly formulaLatex: FormulaLatexCoordinator;
  private readonly ownsFormulaLatex: boolean;
  private readonly unsubscribeFormulaLatex: () => void;
  private readonly unsubscribeResultCommits: () => void;
  private readonly ownsLayoutAnalyzer: boolean;
  private resultMaintenance?: Pick<
    FigureResultMaintenanceService,
    | "commitResultRecycle"
    | "prepareResultRecycle"
    | "previewAttachmentQuarantine"
    | "quarantineAttachments"
  >;
  private readonly readerDocuments = new Map<
    PdfReader,
    ReaderDocumentRegistration
  >();
  private readerToolbarRegistration?: ReaderToolbarRegistration;
  private readonly sidebarPanels = new Map<PdfReader, FigureSidebarPanel>();
  private started = false;

  private readonly renderReaderHandler: _ZoteroTypes.Reader.EventHandler<"renderToolbar"> =
    ({ doc, reader }) => {
      if (!this.started) return;
      if (reader.type !== "pdf" || !this.ownsReader(reader)) return;
      this.attachReaderSafely(reader as PdfReader, doc);
    };

  constructor(
    private readonly win: Window,
    dependencies?: {
      formulaLatex?: FormulaLatexCoordinator;
      layoutAnalyzer: LayoutAnalyzer;
      openFormulaReview?: (entryID: string) => void;
      readerHost?: ReaderHostAdapter;
      resultMaintenance?: Pick<
        FigureResultMaintenanceService,
        | "commitResultRecycle"
        | "prepareResultRecycle"
        | "previewAttachmentQuarantine"
        | "quarantineAttachments"
      >;
      resultStore: FigureResultStore;
    },
  ) {
    this.resultStore = dependencies?.resultStore ?? new FigureResultStore();
    this.layoutAnalyzer =
      dependencies?.layoutAnalyzer ?? new LayoutAnalyzer(this.resultStore);
    this.formulaLatex =
      dependencies?.formulaLatex ??
      new FormulaLatexCoordinator(this.resultStore);
    this.openFormulaReview = dependencies?.openFormulaReview;
    this.readerHost = dependencies?.readerHost ?? readerHostAdapter;
    this.resultMaintenance = dependencies?.resultMaintenance;
    this.ownsFormulaLatex = dependencies?.formulaLatex === undefined;
    this.unsubscribeFormulaLatex = this.formulaLatex.subscribe((update) =>
      this.handleFormulaLatexUpdate(update),
    );
    this.unsubscribeResultCommits =
      typeof this.resultStore.subscribeCommits === "function"
        ? this.resultStore.subscribeCommits((event) =>
            this.handleResultStoreCommit(event),
          )
        : () => undefined;
    this.outputService = new FigureOutputService(this.resultStore);
    this.ownsLayoutAnalyzer = dependencies === undefined;
  }

  public start(): void {
    if (this.disposed || this.started) return;
    this.started = true;
    const cleanupError = retryPendingReaderToolbarCleanups();
    if (cleanupError) {
      Zotero.logError(cleanupError);
      this.started = false;
      return;
    }
    this.readerToolbarRegistration = this.readerHost.registerToolbarListener(
      this.renderReaderHandler,
      config.addonID,
    );
    if (!this.readerToolbarRegistration.active) {
      const registration = this.readerToolbarRegistration;
      Zotero.logError(
        registration.error ??
          new Error("Zotero Reader sidebar integration is unavailable"),
      );
      const disposeError = registration.dispose();
      if (disposeError) Zotero.logError(disposeError);
      this.readerToolbarRegistration = undefined;
      this.started = false;
      return;
    }
    this.hydrateExistingReaders();
  }

  public refreshFormulaReviewStatus(
    libraryID: number,
    attachmentKey: string,
  ): void {
    for (const [reader, panel] of this.sidebarPanels) {
      const attachment = this.readerHost.getAttachment(reader);
      if (
        attachment?.libraryID === libraryID &&
        attachment.key === attachmentKey
      ) {
        panel.reloadResults();
      }
    }
  }

  public dispose(): void {
    if (this.disposed) return;
    this.disposed = true;
    this.started = false;
    const registration = this.readerToolbarRegistration;
    let unregisterError: Error | undefined;
    for (let attempt = 0; registration?.active && attempt < 3; attempt++) {
      unregisterError = registration.dispose();
    }
    if (!registration?.active) this.readerToolbarRegistration = undefined;
    if (unregisterError && registration?.active) {
      pendingReaderToolbarCleanups.add(registration);
      Zotero.logError(unregisterError);
    }
    for (const controller of this.activeAnalyses.values()) controller.abort();
    this.activeAnalyses.clear();
    this.unsubscribeFormulaLatex();
    this.unsubscribeResultCommits();
    if (this.ownsFormulaLatex) this.formulaLatex.dispose();
    if (this.ownsLayoutAnalyzer) this.layoutAnalyzer.dispose();
    if (this.hydrateTimeoutID !== undefined) {
      this.win.clearTimeout(this.hydrateTimeoutID);
      this.hydrateTimeoutID = undefined;
    }
    if (this.prewarmIdleID !== undefined) {
      this.win.cancelIdleCallback(this.prewarmIdleID);
      this.prewarmIdleID = undefined;
    }
    if (this.prewarmTimeoutID !== undefined) {
      this.win.clearTimeout(this.prewarmTimeoutID);
      this.prewarmTimeoutID = undefined;
    }
    for (const registration of this.readerDocuments.values()) {
      registration.document.defaultView?.removeEventListener(
        "pagehide",
        registration.handlePageHide,
      );
    }
    this.readerDocuments.clear();
    for (const panel of this.sidebarPanels.values()) panel.dispose();
    this.sidebarPanels.clear();
  }

  private async runAnalysis(reader: PdfReader): Promise<void> {
    if (this.activeAnalyses.has(reader)) return;
    const attachment = this.readerHost.getAttachment(reader);
    if (!attachment) {
      Zotero.logError(
        new Error("Zotero Reader attachment access is unavailable"),
      );
      return;
    }
    const controller = new this.win.AbortController();
    this.activeAnalyses.set(reader, controller);
    this.refreshSidebarControls(reader);
    const panel = this.sidebarPanels.get(reader);
    let latestProgress = 0;
    let analysisSucceeded = false;
    panel?.updateAnalysisProgress(
      getString("progress-initializing"),
      latestProgress,
    );
    const startedAt = Date.now();
    try {
      const summary = await this.layoutAnalyzer.analyzeAttachment(
        attachment,
        {
          update: (text, progress) => {
            latestProgress = progress;
            panel?.updateAnalysisProgress(text, progress);
          },
        },
        {
          signal: controller.signal,
          annotationReader: reader,
          syncAnnotations:
            getPref("syncAnnotations") === true &&
            this.readerHost.getCapabilities(reader).annotations,
        },
      );
      analysisSucceeded = true;
      panel?.updateAnalysisProgress(
        getString("progress-done", {
          args: {
            annotations: summary.annotationsCreated,
            count: summary.resultsCreated,
            removed: summary.resultsRemoved,
            seconds: Math.round((Date.now() - startedAt) / 1_000),
            skipped: summary.resultsSkipped,
          },
        }),
        100,
        "success",
        3_000,
      );
    } catch (error) {
      if (isCancellationError(error)) {
        panel?.updateAnalysisProgress(
          getString("progress-cancelled"),
          latestProgress,
          "cancelled",
          1_500,
        );
        return;
      }
      const resolvedError = toError(error);
      Zotero.logError(resolvedError);
      panel?.updateAnalysisProgress(
        getString("progress-error", {
          args: { message: resolvedError.message },
        }),
        latestProgress,
        "error",
      );
    } finally {
      this.activeAnalyses.delete(reader);
      if (analysisSucceeded && this.started && !controller.signal.aborted) {
        this.formulaLatex.recognizeAttachment(attachment);
      }
      this.refreshSidebarControls(reader);
      this.reloadSidebarResults(reader);
    }
  }

  private cancelAnalysis(reader: PdfReader): void {
    this.activeAnalyses.get(reader)?.abort();
  }

  private async addAllToNote(
    reader: PdfReader,
    results: readonly StoredFigureResult[],
  ): Promise<void> {
    await this.createNoteFromResults(this.requireAttachment(reader), results);
  }

  private async addResultToNote(
    reader: PdfReader,
    result: StoredFigureResult,
  ): Promise<void> {
    await this.createNoteFromResults(this.requireAttachment(reader), [result]);
  }

  private async syncResultsToAnnotations(reader: PdfReader): Promise<void> {
    const popup = this.createProgress(getString("progress-sync-annotations"));
    const mode: DuplicateMode =
      getPref("duplicateMode") === "skip-existing"
        ? "skip-existing"
        : "replace-page";
    try {
      const { created, removed, skipped } =
        await this.outputService.syncStoredResultsToAnnotations(
          this.requireAttachment(reader),
          mode,
        );
      popup
        .changeLine({
          text: getString("progress-sync-annotations-done", {
            args: { created, removed, skipped },
          }),
          type: "success",
        })
        .startCloseTimer(2_000);
    } catch (error) {
      popup.changeLine({ text: toError(error).message, type: "fail" });
      throw error;
    }
  }

  private async createNoteFromResults(
    attachment: Zotero.Item,
    results: readonly StoredFigureResult[],
  ): Promise<void> {
    if (results.length === 0) return;
    const popup = this.createProgress(getString("progress-add-note"));
    try {
      const note = await this.outputService.createNoteFromResults(
        attachment,
        results,
      );
      if (!note) {
        popup
          .changeLine({
            text: getString("progress-add-note-no-approved"),
            type: "default",
          })
          .startCloseTimer(3_000);
        return;
      }
      popup.changeLine({ type: "success" }).startCloseTimer(1_000);
    } catch (error) {
      const resolvedError = toError(error);
      popup.changeLine({ text: resolvedError.message, type: "fail" });
      throw error;
    }
  }

  private async confirmClearResults(
    reader: PdfReader,
    results: readonly StoredFigureResult[],
  ): Promise<string | undefined> {
    const attachment = this.requireAttachment(reader);
    const preview =
      await this.getResultMaintenance().previewAttachmentQuarantine({
        attachmentKey: attachment.key,
        libraryID: attachment.libraryID,
      });
    if (preview.resultCount !== results.length) {
      this.sidebarPanels.get(reader)?.reloadResults();
      this.win.alert(getString("error-recycle-results-changed"));
      return undefined;
    }
    const confirmed = this.win.confirm(
      getString("confirm-clear-results-recycle", {
        args: {
          approved: preview.approvedFormulaCount,
          count: preview.resultCount,
        },
      }),
    );
    if (!confirmed) return undefined;
    if (
      preview.approvedFormulaCount > 0 &&
      !this.win.confirm(
        getString("confirm-recycle-approved", {
          args: { approved: preview.approvedFormulaCount },
        }),
      )
    ) {
      return undefined;
    }
    return preview.stateToken;
  }

  private async clearResults(
    reader: PdfReader,
    expectedStateToken: string,
  ): Promise<void> {
    const attachment = this.requireAttachment(reader);
    const report = await this.getResultMaintenance().quarantineAttachments([
      {
        attachmentKey: attachment.key,
        expectedStateToken,
        libraryID: attachment.libraryID,
      },
    ]);
    if (report.quarantined !== 1) {
      this.win.alert(
        getString(
          report.failed.some(
            ({ reason }) => reason === "attachment-state-changed",
          )
            ? "error-recycle-results-changed"
            : "error-recycle-results-failed",
        ),
      );
      throw new Error("The PDF results were not moved to the recycle bin");
    }
  }

  private async removeResult(
    reader: PdfReader,
    result: StoredFigureResult,
  ): Promise<void> {
    const attachment = this.requireAttachment(reader);
    const maintenance = this.getResultMaintenance();
    const plan = await maintenance.prepareResultRecycle([
      {
        attachmentKey: attachment.key,
        libraryID: attachment.libraryID,
        resultID: result.id,
      },
    ]);
    if (
      !this.win.confirm(
        getString("confirm-recycle-results", {
          args: {
            approved: plan.approvedFormulaCount,
            count: plan.resultCount,
            hidden: 0,
          },
        }),
      )
    ) {
      return;
    }
    if (
      plan.approvedFormulaCount > 0 &&
      !this.win.confirm(
        getString("confirm-recycle-approved", {
          args: { approved: plan.approvedFormulaCount },
        }),
      )
    ) {
      return;
    }
    const report = await maintenance.commitResultRecycle(plan);
    if (report.failed.length || report.movedResultIDs.length !== 1) {
      this.sidebarPanels.get(reader)?.reloadResults();
      this.win.alert(
        getString(
          report.failed.some(
            ({ reason }) => reason === "attachment-state-changed",
          )
            ? "error-recycle-results-changed"
            : "error-recycle-result-failed",
        ),
      );
      return;
    }
    this.reloadSidebarResults(reader);
  }

  private async editResultComment(
    reader: PdfReader,
    result: StoredFigureResult,
    comment: string,
  ): Promise<StoredFigureResult | undefined> {
    const attachment = this.requireAttachment(reader);
    const updated = await this.resultStore.updateComment(
      attachment,
      result.id,
      comment,
    );
    if (!updated) return undefined;
    try {
      await updateGeneratedAnnotationCommentForCandidate(attachment, updated);
    } catch (error) {
      Zotero.logError(toError(error));
    }
    return updated;
  }

  private async prepareResultCorrection(
    reader: PdfReader,
    result: StoredFigureResult,
    signal: AbortSignal,
  ): Promise<{
    detectedRect: [number, number, number, number];
    imageURL: string;
    pageAspectRatio: number;
    rect: [number, number, number, number];
  }> {
    const preview = await this.layoutAnalyzer.createResultCorrectionPreview(
      this.requireAttachment(reader),
      result,
      signal,
    );
    return {
      detectedRect: preview.detectedRect,
      imageURL: bytesToDataURL(new Uint8Array(preview.image), "image/png"),
      pageAspectRatio: preview.pageAspectRatio,
      rect: preview.rect,
    };
  }

  private async correctResultRegion(
    reader: PdfReader,
    result: StoredFigureResult,
    rect: [number, number, number, number],
    signal: AbortSignal,
  ): Promise<StoredFigureResult | undefined> {
    const popup = this.createProgress(getString("progress-correct-region"));
    try {
      const attachment = this.requireAttachment(reader);
      const updated = await this.layoutAnalyzer.correctResultRegion(
        attachment,
        result,
        rect,
        signal,
      );
      if (!updated) {
        popup.close();
        return undefined;
      }
      try {
        await updateGeneratedAnnotationPositionForCandidate(
          attachment,
          result,
          updated,
        );
      } catch (error) {
        Zotero.logError(toError(error));
      }
      popup
        .changeLine({
          text: getString("progress-correct-region-done"),
          type: "success",
        })
        .startCloseTimer(1_000);
      this.formulaLatex.publish(attachment, updated);
      return updated;
    } catch (error) {
      if (signal.aborted || isCancellationError(error)) {
        popup.close();
        throw error;
      }
      popup.changeLine({ text: toError(error).message, type: "fail" });
      throw error;
    }
  }

  private async copyResultImage(
    reader: PdfReader,
    result: StoredFigureResult,
  ): Promise<void> {
    const image = await getReaderImageCropDataURL(
      reader,
      result,
      result.imagePath,
    );
    await copyReaderAnnotationImage(reader, image);
  }

  private async copyResultLatex(
    reader: PdfReader,
    result: StoredFigureResult,
  ): Promise<StoredFigureResult> {
    const updated = await this.recognizeResultLatex(reader, result);
    Zotero.Utilities.Internal.copyTextToClipboard(
      updated.latex ?? result.latex ?? "",
    );
    return updated;
  }

  private async confirmResultLatexCopy(
    reader: PdfReader,
    result: StoredFigureResult,
  ): Promise<boolean> {
    const formulaCase = await this.resultStore.readFormulaCase(
      this.requireAttachment(reader),
      result.id,
    );
    return (
      (formulaCase !== undefined && isFormulaCaseHumanApproved(formulaCase)) ||
      this.win.confirm(getString("review-copy-unapproved-warning"))
    );
  }

  private async rerecognizeResultLatex(
    reader: PdfReader,
    result: StoredFigureResult,
  ): Promise<StoredFigureResult> {
    return this.recognizeResultLatex(reader, result, true);
  }

  private async recognizeResultLatex(
    reader: PdfReader,
    result: StoredFigureResult,
    force = false,
  ): Promise<StoredFigureResult> {
    try {
      return await this.formulaLatex.recognize(
        this.requireAttachment(reader),
        result,
        {
          force,
          ...(force
            ? { operationNonce: createRecognitionOperationNonce(this.win) }
            : {}),
        },
      );
    } catch (error) {
      if (isCancellationError(error)) throw error;
      throw this.localizeFormulaLatexError(error);
    }
  }

  private async editResultLatex(
    reader: PdfReader,
    edit: FormulaLatexEditSnapshot,
    latex: string,
  ): Promise<StoredFigureResult | undefined> {
    return this.formulaLatex.update(
      this.requireAttachment(reader),
      edit.result.id,
      latex,
      edit,
    );
  }

  private async prepareResultLatexEdit(
    reader: PdfReader,
    result: StoredFigureResult,
  ): Promise<FormulaLatexEditSnapshot | undefined> {
    return this.formulaLatex.prepareEdit(
      this.requireAttachment(reader),
      result.id,
    );
  }

  private localizeFormulaLatexError(value: unknown): Error {
    if (!(value instanceof FormulaLatexServiceError)) {
      return new Error(getString("error-formula-api-failed"));
    }
    switch (value.code) {
      case "missing-key":
        return new Error(getString("error-formula-api-key-missing"));
      case "http":
        return new Error(
          getString("error-formula-api-http", {
            args: { status: value.status ?? "-" },
          }),
        );
      case "network":
        return new Error(getString("error-formula-api-network"));
      case "timeout":
        return new Error(getString("error-formula-api-timeout"));
      case "invalid-response":
        return new Error(getString("error-formula-api-response"));
    }
  }

  private async saveResultImage(
    reader: PdfReader,
    result: StoredFigureResult,
  ): Promise<void> {
    const image = await getReaderImageCropDataURL(
      reader,
      result,
      result.imagePath,
    );
    await saveReaderAnnotationImage(reader, image);
  }

  private async navigateToResult(
    reader: PdfReader,
    result: StoredFigureResult,
  ): Promise<void> {
    await navigateToReaderAnnotation(reader, {
      id: result.id,
      position: { pageIndex: result.pageIndex, rects: [result.rect] },
      tags: [],
      type: "image",
    });
  }

  private createProgress(text: string): ProgressWindowHelper {
    return new ztoolkit.ProgressWindow(config.addonName, {
      closeOtherProgressWindows: true,
      closeTime: -1,
      window: this.win,
    })
      .createLine({ text, type: "default" })
      .show();
  }

  private refreshSidebarControls(reader: PdfReader): void {
    this.sidebarPanels.get(reader)?.refreshControls();
  }

  private reloadSidebarResults(reader: PdfReader): void {
    this.sidebarPanels.get(reader)?.reloadResults();
  }

  private registerReader(reader: PdfReader, doc: Document): void {
    const attachment = this.requireAttachment(reader);
    this.registerReaderDocument(reader, doc);
    let panel = this.sidebarPanels.get(reader);
    if (!panel) {
      panel = new FigureSidebarPanel({
        getCachedTranslations: (contextKey) =>
          this.resultStore.getCachedTranslations(attachment, contextKey),
        getFormulaCaseStatuses: (results) =>
          this.getFormulaCaseStatuses(reader, results),
        getResults: () => this.resultStore.list(attachment),
        isAnalyzing: () => this.activeAnalyses.has(reader),
        onAddAllToNote: (results) => this.addAllToNote(reader, results),
        onAddToNote: (result) => this.addResultToNote(reader, result),
        onAnalyze: () => this.runAnalysis(reader),
        onCancelAnalysis: () => this.cancelAnalysis(reader),
        onCacheTranslations: (contextKey, updates) =>
          this.resultStore.saveTranslations(attachment, contextKey, updates),
        onClear: (expectedStateToken) =>
          this.clearResults(reader, expectedStateToken),
        onConfirmClear: (results) => this.confirmClearResults(reader, results),
        onCopyImage: (result) => this.copyResultImage(reader, result),
        onConfirmLatexCopy: (result) =>
          this.confirmResultLatexCopy(reader, result),
        onCopyLatex: (result) => this.copyResultLatex(reader, result),
        onCorrectRegion: (result, rect, signal) =>
          this.correctResultRegion(reader, result, rect, signal),
        onEditComment: (result, comment) =>
          this.editResultComment(reader, result, comment),
        onEditLatex: (edit, latex) => this.editResultLatex(reader, edit, latex),
        onGoToPage: (result) => this.navigateToResult(reader, result),
        onOpenFormulaReview: (result) =>
          this.openFormulaReview?.(
            `${attachment.libraryID}:${attachment.key}:${result.id}`,
          ),
        onRemove: (result) => this.removeResult(reader, result),
        onRerecognizeLatex: (result) =>
          this.rerecognizeResultLatex(reader, result),
        onResultsDisplayed: () =>
          this.formulaLatex.recognizeAttachment(attachment),
        onPrepareCorrection: (result, signal) =>
          this.prepareResultCorrection(reader, result, signal),
        onPrepareLatexEdit: (result) =>
          this.prepareResultLatexEdit(reader, result),
        onSaveImage: (result) => this.saveResultImage(reader, result),
        onSyncAnnotations: () => this.syncResultsToAnnotations(reader),
        ownerWindow: this.win,
        reader,
        readerHost: this.readerHost,
      });
      this.sidebarPanels.set(reader, panel);
    }
    panel.attach(doc);
    this.schedulePrewarm();
  }

  private attachReaderSafely(reader: PdfReader, doc: Document): void {
    try {
      this.registerReader(reader, doc);
    } catch (error) {
      Zotero.logError(toError(error));
    }
  }

  private async getFormulaCaseStatuses(
    reader: PdfReader,
    results: readonly StoredFigureResult[],
  ): Promise<ReadonlyMap<string, FormulaCaseStatus>> {
    const statuses = new Map<string, FormulaCaseStatus>();
    await Promise.all(
      results
        .filter(({ kind }) => kind === "formula")
        .map(async (result) => {
          try {
            const formulaCase = await this.resultStore.readFormulaCase(
              this.requireAttachment(reader),
              result.id,
            );
            if (formulaCase) statuses.set(result.id, formulaCase.status);
          } catch (error) {
            Zotero.logError(toError(error));
          }
        }),
    );
    return statuses;
  }

  private handleFormulaLatexUpdate(update: FormulaLatexUpdate): void {
    for (const [reader, panel] of this.sidebarPanels) {
      const attachment = this.readerHost.getAttachment(reader);
      if (
        attachment?.libraryID === update.libraryID &&
        attachment.key === update.attachmentKey
      ) {
        panel.updateFormulaLatex(update.result);
      }
    }
  }

  private handleResultStoreCommit(event: FigureResultCommitEvent): void {
    if (event.origin !== "storage-maintenance") return;
    for (const [reader, panel] of this.sidebarPanels) {
      const attachment = this.readerHost.getAttachment(reader);
      if (
        attachment?.libraryID === event.libraryID &&
        attachment.key === event.attachmentKey
      ) {
        panel.reloadResults();
      }
    }
  }

  private getResultMaintenance(): Pick<
    FigureResultMaintenanceService,
    | "commitResultRecycle"
    | "prepareResultRecycle"
    | "previewAttachmentQuarantine"
    | "quarantineAttachments"
  > {
    return (this.resultMaintenance ??= new FigureResultMaintenanceService({
      onAttachmentChange: (target) =>
        this.resultStore.publishAttachmentChange(target),
    }));
  }

  private registerReaderDocument(reader: PdfReader, document: Document): void {
    const current = this.readerDocuments.get(reader);
    if (current?.document === document) return;
    current?.document.defaultView?.removeEventListener(
      "pagehide",
      current.handlePageHide,
    );
    const handlePageHide = () => {
      const registered = this.readerDocuments.get(reader);
      if (registered?.document !== document) return;
      this.readerDocuments.delete(reader);
      this.activeAnalyses.get(reader)?.abort();
      const panel = this.sidebarPanels.get(reader);
      if (panel) {
        this.sidebarPanels.delete(reader);
        panel.dispose();
      }
    };
    this.readerDocuments.set(reader, {
      document,
      handlePageHide,
    });
    document.defaultView?.addEventListener("pagehide", handlePageHide, {
      once: true,
    });
  }

  private hydrateExistingReaders(attempt = 0): void {
    this.hydrateTimeoutID = undefined;
    if (!this.started) return;
    const probe = this.readerHost.probeExistingPdfReaderDocuments(this.win);
    if (!probe.available) {
      if (probe.error) Zotero.logError(probe.error);
      return;
    }
    let pending = false;
    for (const { document: doc, reader } of probe.readers) {
      if (!hasReaderUI(doc)) {
        pending = true;
        continue;
      }
      this.attachReaderSafely(reader, doc);
    }
    if (pending && attempt < 20) {
      this.hydrateTimeoutID = this.win.setTimeout(
        () => this.hydrateExistingReaders(attempt + 1),
        250,
      );
    }
  }

  private schedulePrewarm(): void {
    if (this.prewarmScheduled) return;
    this.prewarmScheduled = true;
    const run = () => {
      this.prewarmIdleID = undefined;
      this.prewarmTimeoutID = undefined;
      if (!this.started) return;
      void this.layoutAnalyzer.prewarm().catch((error) => {
        if (!isCancellationError(error)) Zotero.logError(toError(error));
      });
    };
    if (typeof this.win.requestIdleCallback === "function") {
      this.prewarmIdleID = this.win.requestIdleCallback(run, {
        timeout: 5_000,
      });
    } else {
      this.prewarmTimeoutID = this.win.setTimeout(run, 1_500);
    }
  }

  private ownsReader(reader: _ZoteroTypes.ReaderInstance): boolean {
    return this.readerHost.isOwnedByWindow(reader, this.win);
  }

  private requireAttachment(reader: PdfReader): Zotero.Item {
    return this.readerHost.requireAttachment(reader);
  }
}

function toError(value: unknown): Error {
  return value instanceof Error ? value : new Error(String(value));
}

function retryPendingReaderToolbarCleanups(): Error | undefined {
  let lastError: Error | undefined;
  for (const registration of pendingReaderToolbarCleanups) {
    for (let attempt = 0; registration.active && attempt < 3; attempt++) {
      lastError = registration.dispose();
    }
    if (!registration.active) pendingReaderToolbarCleanups.delete(registration);
  }
  return pendingReaderToolbarCleanups.size ? lastError : undefined;
}

function createRecognitionOperationNonce(ownerWindow: Window): string {
  const randomUUID = (
    ownerWindow.crypto as Crypto & { randomUUID?: () => string }
  ).randomUUID;
  return randomUUID
    ? randomUUID.call(ownerWindow.crypto)
    : `${Date.now()}-${Math.random().toString(36).slice(2)}`;
}

function hasReaderUI(document: Document | undefined): document is Document {
  try {
    if (!document) return false;
    return document.querySelector("#reader-ui") !== null;
  } catch {
    return false;
  }
}
