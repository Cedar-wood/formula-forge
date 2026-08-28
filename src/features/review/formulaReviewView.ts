import { StreamLanguage } from "@codemirror/language";
import { stexMath } from "@codemirror/legacy-modes/mode/stex";
import { Compartment, EditorState, type Extension } from "@codemirror/state";
import { basicSetup, EditorView } from "codemirror";
import { config } from "../../../package.json";
import type { FormulaBatchTarget } from "../../domain/formulaBatch";
import {
  buildFormulaReviewDocumentOrdinals,
  FORMULA_REVIEW_ALL_DOCUMENTS,
  filterFormulaReviewQueue,
  filterFormulaReviewQueueByDocument,
  getFormulaReviewAttachmentKey,
  getFormulaReviewDocumentKey,
  getFormulaReviewPageKey,
  groupFormulaReviewQueue,
  isFormulaReviewQueueStatus,
  normalizeFormulaPaperReference,
  searchFormulaReviewQueue,
  shouldApplyFormulaReviewUpdate,
  shouldShowFormulaReviewLibraryName,
  shouldWarnBeforeFormulaCopy,
  type FormulaReviewImage,
  type FormulaReviewQueueEntry,
  type FormulaReviewQueueFilter,
  type FormulaReviewSnapshot,
  type FormulaReviewUpdateEvent,
  type RejectFormulaReviewRequest,
  type RequestFormulaModelReview,
  type RequestFormulaRecognition,
  type SaveAndApproveFormulaReviewRequest,
  type SaveFormulaReviewDraftRequest,
} from "../../domain/formulaReview";
import type {
  FormulaLatexBatchProgress,
  FormulaLatexBatchSummary,
  FormulaLatexSelectedBatchOptions,
} from "../../services/formula/formulaLatexCoordinator";
import { isCancellationError } from "../../utils/cancellation";
import { renderLatexToString } from "../../utils/renderLatex";

const L10N_PREFIX = `${config.addonRef}-`;
const PREVIEW_DELAY_MS = 80;
const REVIEW_SEARCH_DEBOUNCE_MS = 120;

export function createReviewEditorInteractionExtensions(
  readOnly: boolean,
): Extension {
  return [
    EditorState.readOnly.of(readOnly),
    EditorView.editable.of(!readOnly),
    EditorView.contentAttributes.of({
      "aria-readonly": String(readOnly),
    }),
  ];
}

export interface FormulaReviewApi {
  copyCandidate(
    entryID: string,
    candidateID: string,
    latexOverride?: string,
  ): Promise<void>;
  copyImage(entryID: string): Promise<void>;
  getProviderProfiles(): readonly FormulaReviewProviderOption[];
  getRequestedEntryID(): string | undefined;
  loadQueue(): Promise<FormulaReviewSnapshot>;
  openSource(entryID: string): Promise<void>;
  readImage(entryID: string): Promise<FormulaReviewImage>;
  recognizeFormulae(
    targets: readonly FormulaBatchTarget[],
    options?: FormulaLatexSelectedBatchOptions,
  ): Promise<FormulaLatexBatchSummary>;
  reject(request: RejectFormulaReviewRequest): Promise<FormulaReviewQueueEntry>;
  requestIndependentRecognition(
    request: RequestFormulaRecognition,
  ): Promise<FormulaReviewQueueEntry>;
  requestModelReview(
    request: RequestFormulaModelReview,
  ): Promise<FormulaReviewQueueEntry>;
  saveAndApprove(
    request: SaveAndApproveFormulaReviewRequest,
  ): Promise<FormulaReviewQueueEntry>;
  saveDraft(
    request: SaveFormulaReviewDraftRequest,
  ): Promise<FormulaReviewQueueEntry>;
  subscribeFocus(listener: (entryID: string) => void): () => void;
  subscribeUpdates?(
    listener: (event: FormulaReviewUpdateEvent) => void,
  ): () => void;
}

export interface FormulaReviewProviderOption {
  active: boolean;
  displayName: string;
  id: string;
  model: string;
  roles: readonly ("recognition" | "review")[];
}

interface FormulaReviewAddon {
  api?: { formulaReview?: FormulaReviewApi };
}

interface ReviewLocalization {
  formatValue(
    messageID: string,
    args?: Record<string, number | string>,
  ): Promise<string | null>;
  setAttributes(
    element: Element,
    messageID: string,
    args?: Record<string, number | string>,
  ): void;
}

interface ReviewElements {
  actionStatus: HTMLParagraphElement;
  batchApprove: HTMLButtonElement;
  batchRecognize: HTMLButtonElement;
  candidateList: HTMLElement;
  candidateMeta: HTMLParagraphElement;
  candidateSelect: HTMLSelectElement;
  cancelRecognition: HTMLButtonElement;
  caseView: HTMLElement;
  copy: HTMLButtonElement;
  copyImage: HTMLButtonElement;
  documentTitle: HTMLElement;
  documentFilter: HTMLSelectElement;
  draftState: HTMLElement;
  editorHost: HTMLElement;
  emptyState: HTMLElement;
  errorBanner: HTMLElement;
  formulaImage: HTMLImageElement;
  imageState: HTMLElement;
  next: HTMLButtonElement;
  openSource: HTMLButtonElement;
  previous: HTMLButtonElement;
  preview: HTMLElement;
  previewError: HTMLElement;
  providerProfile: HTMLSelectElement;
  queueCount: HTMLElement;
  queueList: HTMLElement;
  queueResizer: HTMLElement;
  queueSearch: HTMLInputElement;
  refresh: HTMLButtonElement;
  reject: HTMLButtonElement;
  resetDraft: HTMLButtonElement;
  reviewHistory: HTMLElement;
  reviewHistoryCount: HTMLElement;
  requestModelReview: HTMLButtonElement;
  requestRecognition: HTMLButtonElement;
  saveApprove: HTMLButtonElement;
  saveDraft: HTMLButtonElement;
  selectVisible: HTMLInputElement;
  selectionCount: HTMLElement;
  sourceCaption: HTMLElement;
  sourceMeta: HTMLParagraphElement;
  staleWarning: HTMLParagraphElement;
  statusBadge: HTMLElement;
  statusFilter: HTMLSelectElement;
}

export class FormulaReviewView {
  private activeActionEntryID?: string;
  private actionRequestID = 0;
  private activeFilter: FormulaReviewQueueFilter = "pending";
  private activeDocumentKey = FORMULA_REVIEW_ALL_DOCUMENTS;
  private allEntries: FormulaReviewQueueEntry[] = [];
  private batchRecognitionController?: AbortController;
  private busy = false;
  private currentCandidateID?: string;
  private currentEntryID?: string;
  private conflictedEntry?: FormulaReviewQueueEntry;
  private readonly userExpandedAttachmentKeys = new Set<string>();
  private readonly userExpandedDocumentKeys = new Set<string>();
  private readonly userExpandedPageKeys = new Set<string>();
  private disposed = false;
  private decisionBusy = false;
  private documentOrdinals: ReadonlyMap<string, number> = new Map();
  private discardWarning = "Discard the unsaved formula edit?";
  private editor?: EditorView;
  private readonly editorInteraction = new Compartment();
  private editorRevision = 0;
  private externalConflict = false;
  private filteredEntries: FormulaReviewQueueEntry[] = [];
  private imageRequestID = 0;
  private highestSourceGeneration = 0;
  private previewTimer?: number;
  private previewValid = false;
  private providerProfiles: readonly FormulaReviewProviderOption[] = [];
  private queueExpansionInitialized = false;
  private pendingActionUpdates: FormulaReviewUpdateEvent[] = [];
  private refreshRequestID = 0;
  private resizingPointerID?: number;
  private searchQuery = "";
  private reviewSearchTimer?: number;
  private readonly selectedRecognitionEntryIDs = new Set<string>();
  private snapshotLoaded = false;
  private readonly tombstoneGenerations = new Map<string, number>();
  private unsubscribeFocus?: () => void;
  private unsubscribeUpdates?: () => void;

  constructor(
    private readonly viewWindow: Window,
    private readonly api: FormulaReviewApi,
    private readonly elements: ReviewElements = collectElements(
      viewWindow.document,
    ),
  ) {}

  public async start(): Promise<void> {
    this.discardWarning = await localize("review-discard-warning");
    this.bindControls();
    this.createEditor();
    this.unsubscribeFocus = this.api.subscribeFocus((entryID) =>
      this.focusRequestedEntry(entryID),
    );
    this.unsubscribeUpdates = this.api.subscribeUpdates?.((event) =>
      this.receiveExternalUpdate(event),
    );
    await this.refresh(false);
  }

  public dispose(): void {
    if (this.disposed) return;
    this.disposed = true;
    this.actionRequestID++;
    this.activeActionEntryID = undefined;
    this.pendingActionUpdates = [];
    this.batchRecognitionController?.abort();
    this.batchRecognitionController = undefined;
    this.unsubscribeFocus?.();
    this.unsubscribeUpdates?.();
    this.unsubscribeFocus = undefined;
    this.unsubscribeUpdates = undefined;
    if (this.previewTimer !== undefined) {
      this.viewWindow.clearTimeout(this.previewTimer);
      this.previewTimer = undefined;
    }
    if (this.reviewSearchTimer !== undefined) {
      this.viewWindow.clearTimeout(this.reviewSearchTimer);
      this.reviewSearchTimer = undefined;
    }
    this.editor?.destroy();
    this.editor = undefined;
  }

  private bindControls(): void {
    this.elements.statusFilter.addEventListener("change", () => {
      const value = this.elements.statusFilter.value;
      if (
        value !== "all" &&
        value !== "pending" &&
        !isFormulaReviewQueueStatus(value as never)
      ) {
        return;
      }
      if (!this.confirmDiscardDraft()) {
        this.elements.statusFilter.value = this.activeFilter;
        return;
      }
      this.activeFilter = value as FormulaReviewQueueFilter;
      this.renderQueue();
    });
    this.elements.documentFilter.addEventListener("change", () => {
      if (!this.confirmDiscardDraft()) {
        this.elements.documentFilter.value = this.activeDocumentKey;
        return;
      }
      this.activeDocumentKey =
        this.elements.documentFilter.value || FORMULA_REVIEW_ALL_DOCUMENTS;
      this.renderQueue();
    });
    this.elements.queueSearch.addEventListener("input", () => {
      if (!this.confirmDiscardDraft()) {
        this.elements.queueSearch.value = this.searchQuery;
        return;
      }
      this.searchQuery = this.elements.queueSearch.value;
      this.scheduleReviewSearch();
    });
    this.elements.queueSearch.addEventListener("keydown", (event) => {
      if (event.key !== "Escape" || !this.elements.queueSearch.value) return;
      if (!this.confirmDiscardDraft()) return;
      event.preventDefault();
      event.stopPropagation();
      this.cancelReviewSearch();
      this.searchQuery = "";
      this.elements.queueSearch.value = "";
      this.renderQueue();
    });
    this.elements.queueList.addEventListener("keydown", (event) =>
      this.handleQueueKeydown(event),
    );
    this.elements.refresh.addEventListener("click", () => {
      void this.refresh(true);
    });
    this.elements.batchApprove.addEventListener("click", () => {
      void this.batchApproveVisible();
    });
    this.elements.batchRecognize.addEventListener("click", () => {
      void this.batchRecognizeSelected();
    });
    this.elements.cancelRecognition.addEventListener("click", () => {
      this.batchRecognitionController?.abort();
    });
    this.elements.selectVisible.addEventListener("change", () => {
      const eligible = this.getVisibleRecognitionTargets();
      for (const entry of eligible) {
        if (this.elements.selectVisible.checked) {
          this.selectedRecognitionEntryIDs.add(entry.id);
        } else {
          this.selectedRecognitionEntryIDs.delete(entry.id);
        }
      }
      this.syncRecognitionCheckboxes();
      this.updateActionState();
    });
    this.elements.providerProfile.addEventListener("change", () =>
      this.updateActionState(),
    );
    this.elements.candidateSelect.addEventListener("change", () => {
      if (!this.confirmDiscardDraft()) {
        this.elements.candidateSelect.value = this.currentCandidateID ?? "";
        return;
      }
      this.invalidatePendingAction();
      this.selectCandidate(this.elements.candidateSelect.value);
    });
    this.elements.previous.addEventListener("click", () => this.navigate(-1));
    this.elements.next.addEventListener("click", () => this.navigate(1));
    this.elements.copy.addEventListener("click", () => void this.copy());
    this.elements.copyImage.addEventListener(
      "click",
      () => void this.copyImage(),
    );
    this.elements.reject.addEventListener("click", () => void this.reject());
    this.elements.requestRecognition.addEventListener(
      "click",
      () => void this.requestRecognition(),
    );
    this.elements.requestModelReview.addEventListener(
      "click",
      () => void this.requestModelReview(),
    );
    this.elements.saveApprove.addEventListener(
      "click",
      () => void this.saveAndApprove(),
    );
    this.elements.saveDraft.addEventListener(
      "click",
      () => void this.saveDraft(),
    );
    this.elements.resetDraft.addEventListener("click", () => this.resetDraft());
    this.elements.openSource.addEventListener(
      "click",
      () =>
        void this.perform(async () => {
          if (this.currentEntryID)
            await this.api.openSource(this.currentEntryID);
        }),
    );
    this.viewWindow.addEventListener("keydown", (event) =>
      this.handleShortcut(event),
    );
    this.bindQueueResize();
  }

  private bindQueueResize(): void {
    const resizer = this.elements.queueResizer;
    const layout = resizer.parentElement;
    const queue = resizer.previousElementSibling as HTMLElement | null;
    if (!layout || !queue) return;
    const applyWidth = (width: number) => {
      const bounded = Math.max(280, Math.min(420, Math.round(width)));
      layout.style.setProperty("--review-queue-width", `${bounded}px`);
      resizer.setAttribute("aria-valuenow", String(bounded));
    };
    const widthFromPointer = (clientX: number) => {
      const bounds = layout.getBoundingClientRect();
      const rtl = layout.closest('[dir="rtl"]') !== null;
      return rtl ? bounds.right - clientX : clientX - bounds.left;
    };
    resizer.addEventListener("pointerdown", (event) => {
      if (event.button !== 0) return;
      this.resizingPointerID = event.pointerId;
      resizer.setPointerCapture(event.pointerId);
      resizer.classList.add("is-resizing");
      event.preventDefault();
    });
    resizer.addEventListener("pointermove", (event) => {
      if (this.resizingPointerID !== event.pointerId) return;
      applyWidth(widthFromPointer(event.clientX));
    });
    const finishResize = (event: PointerEvent) => {
      if (this.resizingPointerID !== event.pointerId) return;
      this.resizingPointerID = undefined;
      resizer.classList.remove("is-resizing");
      if (resizer.hasPointerCapture(event.pointerId)) {
        resizer.releasePointerCapture(event.pointerId);
      }
    };
    resizer.addEventListener("pointerup", finishResize);
    resizer.addEventListener("pointercancel", finishResize);
    resizer.addEventListener("keydown", (event) => {
      if (event.key !== "ArrowLeft" && event.key !== "ArrowRight") return;
      const rtl = layout.closest('[dir="rtl"]') !== null;
      const logicalDirection = event.key === "ArrowRight" ? 1 : -1;
      applyWidth(
        queue.getBoundingClientRect().width +
          logicalDirection * (rtl ? -10 : 10),
      );
      event.preventDefault();
    });
  }

  private createEditor(): void {
    const isDark = this.viewWindow.matchMedia?.(
      "(prefers-color-scheme: dark)",
    )?.matches;
    this.editor = new EditorView({
      extensions: [
        basicSetup,
        StreamLanguage.define(stexMath),
        EditorView.lineWrapping,
        this.editorInteraction.of(
          createReviewEditorInteractionExtensions(false),
        ),
        EditorView.contentAttributes.of({
          "aria-label": "Formula LaTeX",
          spellcheck: "false",
        }),
        EditorView.updateListener.of((update) => {
          if (update.docChanged) {
            this.editorRevision++;
            this.schedulePreview();
          }
        }),
        EditorView.theme(
          {
            "&": {
              backgroundColor: "transparent",
              color: "inherit",
              height: "100%",
            },
            ".cm-content": { caretColor: "currentColor", padding: "9px 0" },
            ".cm-gutters": {
              backgroundColor: "transparent",
              borderRight: "1px solid var(--review-border)",
              color: "var(--review-muted)",
            },
            ".cm-scroller": {
              fontFamily:
                'ui-monospace, "SFMono-Regular", Consolas, "Liberation Mono", monospace',
              fontSize: "13px",
              lineHeight: "1.5",
              overflow: "auto",
            },
          },
          { dark: Boolean(isDark) },
        ),
      ],
      parent: this.elements.editorHost,
    });
  }

  private async refresh(confirmDiscard: boolean): Promise<void> {
    if (confirmDiscard && !this.confirmDiscardDraft()) return;
    const requestID = ++this.refreshRequestID;
    const editorRevision = this.editorRevision;
    const blocksWorkspace = !this.snapshotLoaded;
    this.setBusy(true);
    this.clearError();
    if (blocksWorkspace) {
      setLocalizedText(this.elements.emptyState, "review-loading");
      this.elements.emptyState.hidden = false;
      this.elements.caseView.hidden = true;
    } else {
      this.elements.caseView.setAttribute("aria-busy", "true");
      setLocalizedText(this.elements.actionStatus, "review-refreshing");
    }
    try {
      this.refreshProviderProfiles();
      const snapshot = await this.api.loadQueue();
      if (this.disposed || requestID !== this.refreshRequestID) return;
      this.snapshotLoaded = true;
      const preserveDraft =
        this.editorRevision !== editorRevision ||
        (!confirmDiscard && (this.hasUnsavedDraft || this.externalConflict));
      const currentChanged = this.mergeSnapshot(snapshot);
      if (currentChanged) this.invalidatePendingAction();
      if (preserveDraft && currentChanged) {
        this.externalConflict = true;
      } else if (!preserveDraft) {
        this.externalConflict = false;
        this.conflictedEntry = undefined;
      }
      const requestedEntryID = this.api.getRequestedEntryID();
      const requestedEntry = requestedEntryID
        ? this.allEntries.find(({ id }) => id === requestedEntryID)
        : undefined;
      if (requestedEntry && !preserveDraft) {
        this.prepareExternalFocus(requestedEntry);
      }
      this.renderQueue(
        preserveDraft
          ? this.currentEntryID
          : (requestedEntryID ?? this.currentEntryID),
        { preserveWorkspace: preserveDraft },
      );
      if (preserveDraft && currentChanged) {
        setLocalizedText(
          this.elements.actionStatus,
          "review-external-update-conflict",
        );
      }
      if (!blocksWorkspace && !(preserveDraft && currentChanged)) {
        setLocalizedText(this.elements.actionStatus, "review-refreshed");
      }
    } catch (error) {
      if (this.disposed || requestID !== this.refreshRequestID) return;
      const errorGeneration = getFormulaReviewErrorGeneration(error);
      if (
        errorGeneration !== undefined &&
        errorGeneration < this.highestSourceGeneration
      ) {
        return;
      }
      this.showError(error);
      if (blocksWorkspace) {
        setLocalizedText(this.elements.emptyState, "review-load-error");
      }
    } finally {
      if (!this.disposed && requestID === this.refreshRequestID) {
        this.elements.caseView.removeAttribute("aria-busy");
        this.setBusy(false);
      }
    }
  }

  private scheduleReviewSearch(): void {
    this.cancelReviewSearch();
    this.reviewSearchTimer = this.viewWindow.setTimeout(() => {
      this.reviewSearchTimer = undefined;
      if (!this.disposed) this.renderQueue();
    }, REVIEW_SEARCH_DEBOUNCE_MS);
  }

  private cancelReviewSearch(): void {
    if (this.reviewSearchTimer === undefined) return;
    this.viewWindow.clearTimeout(this.reviewSearchTimer);
    this.reviewSearchTimer = undefined;
  }

  private get searchExpandsQueue(): boolean {
    return this.searchQuery.trim().length > 0;
  }

  private renderQueue(
    preferredEntryID = this.currentEntryID,
    options: { preserveWorkspace?: boolean } = {},
  ): void {
    const statusEntries = filterFormulaReviewQueue(
      this.allEntries,
      this.activeFilter,
    );
    this.renderDocumentFilter(statusEntries);
    this.filteredEntries = searchFormulaReviewQueue(
      filterFormulaReviewQueueByDocument(statusEntries, this.activeDocumentKey),
      this.searchQuery,
      this.allEntries,
      this.documentOrdinals,
    );
    const selected =
      this.filteredEntries.find(({ id }) => id === preferredEntryID) ??
      this.filteredEntries[0];
    if (
      !this.queueExpansionInitialized &&
      selected &&
      !this.searchExpandsQueue
    ) {
      this.expandEntryPath(selected);
      this.queueExpansionInitialized = true;
    }
    this.reconcileRecognitionSelection();
    const showLibraryName = shouldShowFormulaReviewLibraryName(
      this.filteredEntries,
    );
    this.elements.queueList.replaceChildren(
      ...groupFormulaReviewQueue(this.filteredEntries).map((group) =>
        this.createDocumentGroup(group, showLibraryName),
      ),
    );
    setLocalizedText(this.elements.queueCount, "review-count", {
      count: this.filteredEntries.length,
    });
    this.syncRecognitionCheckboxes();
    if (options.preserveWorkspace) {
      this.updateActionState();
      return;
    }
    if (!selected) {
      this.currentEntryID = undefined;
      this.currentCandidateID = undefined;
      this.elements.caseView.hidden = true;
      this.elements.emptyState.hidden = false;
      setLocalizedText(this.elements.emptyState, "review-empty");
      this.setEditorText("");
      this.updateActionState();
      return;
    }
    this.elements.emptyState.hidden = true;
    this.elements.caseView.hidden = false;
    this.selectEntry(selected.id, false);
  }

  private renderDocumentFilter(
    entries: readonly FormulaReviewQueueEntry[],
  ): void {
    const groups = groupFormulaReviewQueue(entries);
    const showLibraryName = shouldShowFormulaReviewLibraryName(entries);
    const availableKeys = new Set(
      groups.map((group) => getFormulaReviewDocumentKey(group)),
    );
    if (
      this.activeDocumentKey !== FORMULA_REVIEW_ALL_DOCUMENTS &&
      !availableKeys.has(this.activeDocumentKey)
    ) {
      this.activeDocumentKey = FORMULA_REVIEW_ALL_DOCUMENTS;
    }
    const allOption = this.viewWindow.document.createElement("option");
    allOption.value = FORMULA_REVIEW_ALL_DOCUMENTS;
    setLocalizedText(allOption, "review-document-all", {
      count: entries.length,
    });
    const documentOptions = groups.map((group) => {
      const option = this.viewWindow.document.createElement("option");
      option.value = getFormulaReviewDocumentKey(group);
      const count = group.attachments.reduce(
        (documentTotal, attachment) =>
          documentTotal +
          attachment.pages.reduce(
            (attachmentTotal, page) => attachmentTotal + page.entries.length,
            0,
          ),
        0,
      );
      const ownership = showLibraryName ? ` · ${group.libraryName}` : "";
      option.textContent = `${group.documentTitle}${ownership} (${count})`;
      option.title = `${group.documentTitle}${ownership}`;
      return option;
    });
    this.elements.documentFilter.replaceChildren(allOption, ...documentOptions);
    this.elements.documentFilter.value = this.activeDocumentKey;
    this.elements.documentFilter.disabled = this.busy || groups.length === 0;
  }

  private createDocumentGroup(
    group: ReturnType<typeof groupFormulaReviewQueue>[number],
    showLibraryName: boolean,
  ): HTMLElement {
    const document = this.viewWindow.document;
    const section = document.createElement("section");
    section.className = "review-queue-document";
    const documentKey = getFormulaReviewDocumentKey(group);
    section.dataset.documentKey = documentKey;
    const collapsed =
      !this.searchExpandsQueue &&
      !this.userExpandedDocumentKeys.has(documentKey);
    const heading = document.createElement("button");
    heading.type = "button";
    heading.className = "review-queue-document-heading";
    heading.setAttribute("aria-expanded", String(!collapsed));
    const caret = document.createElement("span");
    caret.className = "review-queue-document-caret";
    caret.textContent = "▾";
    caret.setAttribute("aria-hidden", "true");
    const text = document.createElement("span");
    text.className = "review-queue-document-text";
    const kind = document.createElement("span");
    kind.className = "review-queue-node-kind";
    setLocalizedText(kind, "review-tree-document");
    const title = document.createElement("strong");
    title.className = "review-queue-document-title";
    title.textContent = group.documentTitle;
    title.title = group.documentTitle;
    const count = document.createElement("span");
    count.className = "review-queue-document-count";
    setLocalizedText(count, "review-count", {
      count: group.attachments.reduce(
        (documentTotal, attachment) =>
          documentTotal +
          attachment.pages.reduce(
            (attachmentTotal, page) => attachmentTotal + page.entries.length,
            0,
          ),
        0,
      ),
    });
    text.append(kind, title);
    if (showLibraryName) {
      const library = document.createElement("span");
      library.className = "review-queue-document-library";
      library.textContent = group.libraryName;
      library.title = group.libraryName;
      text.append(library);
    }
    heading.append(caret, text, count);
    const body = document.createElement("div");
    body.className = "review-queue-document-body";
    body.hidden = collapsed;
    section.append(heading, body);
    const populateDocumentBody = () => {
      if (body.childElementCount) return;
      const hasSingleAttachment = group.attachments.length === 1;
      for (const attachmentGroup of group.attachments) {
        const attachment = document.createElement("section");
        attachment.className = "review-queue-attachment";
        attachment.classList.toggle(
          "is-single-attachment",
          hasSingleAttachment,
        );
        attachment.title = attachmentGroup.attachmentTitle;
        attachment.setAttribute("aria-label", attachmentGroup.attachmentTitle);
        const attachmentKey = getFormulaReviewAttachmentKey({
          attachmentKey: attachmentGroup.attachmentKey,
          libraryID: group.libraryID,
        });
        attachment.dataset.attachmentKey = attachmentKey;
        const attachmentCollapsed =
          !this.searchExpandsQueue &&
          !this.userExpandedAttachmentKeys.has(attachmentKey);
        const attachmentHeading = document.createElement("button");
        attachmentHeading.type = "button";
        attachmentHeading.className = "review-queue-attachment-heading";
        attachmentHeading.classList.toggle(
          "is-single-attachment",
          hasSingleAttachment,
        );
        attachmentHeading.title = attachmentGroup.attachmentTitle;
        attachmentHeading.setAttribute(
          "aria-label",
          attachmentGroup.attachmentTitle,
        );
        attachmentHeading.setAttribute(
          "aria-expanded",
          String(!attachmentCollapsed),
        );
        const attachmentCaret = document.createElement("span");
        attachmentCaret.className = "review-queue-attachment-caret";
        attachmentCaret.textContent = "▾";
        attachmentCaret.setAttribute("aria-hidden", "true");
        const attachmentText = document.createElement("span");
        attachmentText.className = "review-queue-attachment-text";
        const attachmentKind = document.createElement("span");
        attachmentKind.className =
          "review-queue-node-kind review-queue-pdf-badge";
        setLocalizedText(attachmentKind, "review-tree-pdf");
        const attachmentTitle = document.createElement("strong");
        attachmentTitle.className = "review-queue-attachment-title";
        attachmentTitle.classList.toggle(
          "review-visually-hidden",
          hasSingleAttachment,
        );
        attachmentTitle.textContent = attachmentGroup.attachmentTitle;
        attachmentTitle.title = attachmentGroup.attachmentTitle;
        attachmentText.append(attachmentKind, attachmentTitle);
        const attachmentCount = document.createElement("span");
        attachmentCount.className = "review-queue-attachment-count";
        setLocalizedText(attachmentCount, "review-count", {
          count: attachmentGroup.pages.reduce(
            (total, page) => total + page.entries.length,
            0,
          ),
        });
        attachmentHeading.append(
          attachmentCaret,
          attachmentText,
          attachmentCount,
        );
        const attachmentBody = document.createElement("div");
        attachmentBody.className = "review-queue-attachment-body";
        attachmentBody.hidden = attachmentCollapsed;
        const populateAttachmentBody = () => {
          if (attachmentBody.childElementCount) return;
          for (const pageGroup of attachmentGroup.pages) {
            const page = document.createElement("section");
            page.className = "review-queue-page";
            const pageKey = getFormulaReviewPageKey({
              attachmentKey: attachmentGroup.attachmentKey,
              libraryID: group.libraryID,
              pageIndex: pageGroup.pageIndex,
            });
            page.dataset.pageKey = pageKey;
            const pageCollapsed =
              !this.searchExpandsQueue &&
              !this.userExpandedPageKeys.has(pageKey);
            const pageHeading = document.createElement("button");
            pageHeading.type = "button";
            pageHeading.className = "review-queue-page-heading";
            pageHeading.setAttribute("aria-expanded", String(!pageCollapsed));
            const pageCaret = document.createElement("span");
            pageCaret.className = "review-queue-page-caret";
            pageCaret.textContent = "▾";
            pageCaret.setAttribute("aria-hidden", "true");
            const pageLabel = document.createElement("span");
            pageLabel.className = "review-queue-page-label";
            setLocalizedText(pageLabel, "review-page", {
              page: pageGroup.pageLabel,
            });
            const pageCount = document.createElement("span");
            pageCount.className = "review-queue-page-count";
            setLocalizedText(pageCount, "review-count", {
              count: pageGroup.entries.length,
            });
            pageHeading.append(pageCaret, pageLabel, pageCount);
            const pageList = document.createElement("div");
            pageList.className = "review-queue-page-list";
            pageList.hidden = pageCollapsed;
            const populatePageList = () => {
              if (pageList.childElementCount) return;
              pageList.append(
                ...pageGroup.entries.map((entry) =>
                  this.createQueueItem(entry),
                ),
              );
            };
            if (!pageCollapsed) populatePageList();
            pageHeading.addEventListener("click", () => {
              const nextCollapsed = !pageList.hidden;
              if (!nextCollapsed) populatePageList();
              pageList.hidden = nextCollapsed;
              pageHeading.setAttribute("aria-expanded", String(!nextCollapsed));
              if (!this.searchExpandsQueue) {
                if (nextCollapsed) this.userExpandedPageKeys.delete(pageKey);
                else this.userExpandedPageKeys.add(pageKey);
              }
              this.updateActionState();
            });
            page.append(pageHeading, pageList);
            attachmentBody.append(page);
          }
        };
        if (!attachmentCollapsed) populateAttachmentBody();
        attachmentHeading.addEventListener("click", () => {
          const nextCollapsed = !attachmentBody.hidden;
          if (!nextCollapsed) populateAttachmentBody();
          attachmentBody.hidden = nextCollapsed;
          attachmentHeading.setAttribute(
            "aria-expanded",
            String(!nextCollapsed),
          );
          if (!this.searchExpandsQueue) {
            if (nextCollapsed)
              this.userExpandedAttachmentKeys.delete(attachmentKey);
            else this.userExpandedAttachmentKeys.add(attachmentKey);
          }
          this.updateActionState();
        });
        attachment.append(attachmentHeading, attachmentBody);
        body.append(attachment);
      }
    };
    if (!collapsed) populateDocumentBody();
    heading.addEventListener("click", () => {
      const nextCollapsed = !body.hidden;
      if (!nextCollapsed) populateDocumentBody();
      body.hidden = nextCollapsed;
      heading.setAttribute("aria-expanded", String(!nextCollapsed));
      if (!this.searchExpandsQueue) {
        if (nextCollapsed) this.userExpandedDocumentKeys.delete(documentKey);
        else this.userExpandedDocumentKeys.add(documentKey);
      }
      this.updateActionState();
    });
    return section;
  }

  private createQueueItem(entry: FormulaReviewQueueEntry): HTMLElement {
    const document = this.viewWindow.document;
    const row = document.createElement("div");
    row.className = "review-queue-row";
    const recognizable = this.isEntryAwaitingRecognition(entry);
    row.classList.toggle("is-recognizable", recognizable);
    if (recognizable) {
      const checkbox = document.createElement("input");
      checkbox.type = "checkbox";
      checkbox.className = "review-queue-select";
      checkbox.dataset.entryId = entry.id;
      checkbox.checked = this.selectedRecognitionEntryIDs.has(entry.id);
      checkbox.disabled = Boolean(this.batchRecognitionController);
      void localize("review-select-formula", {
        page: entry.pageLabel,
      }).then((label) => checkbox.setAttribute("aria-label", label));
      checkbox.addEventListener("change", () => {
        if (checkbox.checked) this.selectedRecognitionEntryIDs.add(entry.id);
        else this.selectedRecognitionEntryIDs.delete(entry.id);
        this.syncRecognitionCheckboxes();
        this.updateActionState();
      });
      row.append(checkbox);
    }
    const button = document.createElement("button");
    button.type = "button";
    button.className = "review-queue-item";
    button.dataset.entryId = entry.id;
    const selected = entry.id === this.currentEntryID;
    button.classList.toggle("is-selected", selected);
    if (selected) button.setAttribute("aria-current", "true");
    button.tabIndex = selected ? 0 : -1;
    const heading = document.createElement("span");
    heading.className = "review-queue-item-heading";
    const label = document.createElement("span");
    label.className = "review-queue-item-title";
    this.setEntryLabel(label, entry);
    heading.append(label, this.createStatusBadge(entry.status));
    const latex = document.createElement("span");
    latex.className = "review-queue-item-latex";
    latex.dir = "ltr";
    latex.textContent = this.getEntryLatexSummary(entry) || "—";
    button.append(heading, latex);
    button.addEventListener("click", () => this.selectEntry(entry.id, true));
    row.append(button);
    return row;
  }

  private selectEntry(entryID: string, confirmDiscard: boolean): void {
    if (
      confirmDiscard &&
      entryID !== this.currentEntryID &&
      !this.confirmDiscardDraft()
    ) {
      return;
    }
    const entry = this.filteredEntries.find(({ id }) => id === entryID);
    if (!entry) return;
    if (entry.id !== this.currentEntryID) this.invalidatePendingAction();
    this.currentEntryID = entry.id;
    const queueItems =
      this.elements.queueList.querySelectorAll(".review-queue-item");
    for (let index = 0; index < queueItems.length; index++) {
      const item = queueItems.item(index) as HTMLElement | null;
      if (!item) continue;
      const selected = item.dataset.entryId === entry.id;
      item.classList.toggle("is-selected", selected);
      if (selected) item.setAttribute("aria-current", "true");
      else item.removeAttribute("aria-current");
      item.tabIndex = selected ? 0 : -1;
    }
    this.elements.documentTitle.textContent = entry.documentTitle;
    this.elements.documentTitle.title = entry.documentTitle;
    this.setEntryLabel(this.elements.sourceCaption, entry);
    setLocalizedText(this.elements.sourceMeta, "review-source-meta", {
      attachment: entry.attachmentTitle,
      library: entry.libraryName,
      page: entry.pageLabel,
    });
    this.setStatusBadge(this.elements.statusBadge, entry.status);
    setLocalizedText(
      this.elements.requestRecognition,
      this.isEntryAwaitingRecognition(entry)
        ? "review-request-first-recognition"
        : "review-request-recognition",
    );
    this.populateCandidates(entry);
    this.loadImage(entry.id);
    this.updateActionState();
    this.elements.queueList
      .querySelector<HTMLElement>(`[data-entry-id="${cssEscape(entry.id)}"]`)
      ?.scrollIntoView({ block: "nearest" });
  }

  private populateCandidates(entry: FormulaReviewQueueEntry): void {
    this.elements.candidateSelect.replaceChildren();
    for (const [index, candidate] of entry.candidates.entries()) {
      const option = this.viewWindow.document.createElement("option");
      option.value = candidate.id;
      option.textContent = `#${index + 1} · ${candidate.source}${
        candidate.model ? ` · ${candidate.model}` : ""
      }`;
      this.elements.candidateSelect.append(option);
    }
    const selectedID =
      entry.candidates.find(({ id }) => id === entry.selectedCandidateID)?.id ??
      entry.candidates.at(-1)?.id;
    this.elements.candidateSelect.disabled = !selectedID;
    this.selectCandidate(selectedID);
  }

  private selectCandidate(candidateID: string | undefined): void {
    const entry = this.currentEntry;
    const candidate = entry?.candidates.find(({ id }) => id === candidateID);
    this.currentCandidateID = candidate?.id;
    this.elements.candidateSelect.value = candidate?.id ?? "";
    this.setEditorText(candidate?.latex ?? "");
    this.externalConflict = false;
    this.conflictedEntry = undefined;
    if (!candidate) {
      setLocalizedText(this.elements.candidateMeta, "review-no-candidate");
    } else {
      setLocalizedText(this.elements.candidateMeta, "review-candidate-meta", {
        created: this.formatTimestamp(candidate.createdAt),
        model: candidate.model ?? candidate.adapterId ?? "-",
      });
    }
    this.renderCandidateCards();
    this.renderReviewHistory();
    this.updateActionState();
  }

  private renderCandidateCards(): void {
    const entry = this.currentEntry;
    if (!entry) {
      this.elements.candidateList.replaceChildren();
      return;
    }
    const cards = entry.candidates.map((candidate, index) => {
      const card = this.viewWindow.document.createElement("button");
      card.type = "button";
      card.className = "review-candidate-card";
      card.dataset.candidateId = candidate.id;
      card.setAttribute("role", "option");
      const viewed = candidate.id === this.currentCandidateID;
      card.classList.toggle("is-viewed", viewed);
      card.setAttribute("aria-selected", String(viewed));

      const heading = this.viewWindow.document.createElement("span");
      heading.className = "review-candidate-card-heading";
      const label = this.viewWindow.document.createElement("strong");
      setLocalizedText(label, "review-candidate-index", { index: index + 1 });
      const badges = this.viewWindow.document.createElement("span");
      badges.className = "review-candidate-badges";
      const source = this.viewWindow.document.createElement("span");
      source.className = "review-candidate-source-badge";
      setLocalizedText(source, `review-candidate-source-${candidate.source}`);
      badges.append(source);
      if (candidate.id === entry.selectedCandidateID) {
        const current = this.viewWindow.document.createElement("span");
        current.className = "review-candidate-current-badge";
        setLocalizedText(current, "review-candidate-current");
        badges.append(current);
      }
      heading.append(label, badges);

      const provenance = this.viewWindow.document.createElement("span");
      provenance.className = "review-candidate-provenance";
      provenance.textContent = candidate.model ?? candidate.adapterId ?? "—";
      provenance.title = provenance.textContent;
      const latex = this.viewWindow.document.createElement("span");
      latex.className = "review-candidate-latex";
      latex.dir = "ltr";
      latex.textContent = candidate.latex.trim().replace(/\s+/g, " ") || "—";
      latex.title = candidate.latex;

      const footer = this.viewWindow.document.createElement("span");
      footer.className = "review-candidate-card-footer";
      if (candidate.supersedesCandidateID) {
        const baseIndex = entry.candidates.findIndex(
          ({ id }) => id === candidate.supersedesCandidateID,
        );
        if (baseIndex >= 0) {
          const basedOn = this.viewWindow.document.createElement("span");
          setLocalizedText(basedOn, "review-candidate-based-on", {
            index: baseIndex + 1,
          });
          footer.append(basedOn);
        }
      }
      for (const review of entry.reviews.filter(
        ({ candidateID }) => candidateID === candidate.id,
      )) {
        const verdict = this.viewWindow.document.createElement("span");
        verdict.className = "review-verdict-badge";
        verdict.dataset.decision = review.decision;
        setLocalizedText(verdict, `review-decision-${review.decision}`);
        footer.append(verdict);
      }
      card.append(heading, provenance, latex, footer);
      card.addEventListener("click", () => {
        if (candidate.id === this.currentCandidateID) return;
        if (!this.confirmDiscardDraft()) return;
        this.selectCandidate(candidate.id);
      });
      return card;
    });
    this.elements.candidateList.replaceChildren(...cards);
  }

  private renderReviewHistory(): void {
    const entry = this.currentEntry;
    const candidateID = this.currentCandidateID;
    const reviews =
      entry && candidateID
        ? entry.reviews.filter(
            (review) =>
              review.candidateID === candidateID ||
              review.revisionCandidateID === candidateID,
          )
        : [];
    setLocalizedText(this.elements.reviewHistoryCount, "review-count", {
      count: reviews.length,
    });
    if (!entry || !candidateID || reviews.length === 0) {
      const empty = this.viewWindow.document.createElement("p");
      empty.className = "review-history-empty";
      setLocalizedText(empty, "review-history-empty");
      this.elements.reviewHistory.replaceChildren(empty);
      return;
    }
    const rows = reviews.map((review) => {
      const row = this.viewWindow.document.createElement("article");
      row.className = "review-history-item";
      const heading = this.viewWindow.document.createElement("div");
      heading.className = "review-history-item-heading";
      const kind = this.viewWindow.document.createElement("strong");
      setLocalizedText(kind, `review-kind-${review.kind}`);
      const decision = this.viewWindow.document.createElement("span");
      decision.className = "review-verdict-badge";
      decision.dataset.decision = review.decision;
      setLocalizedText(decision, `review-decision-${review.decision}`);
      heading.append(kind, decision);
      const meta = this.viewWindow.document.createElement("p");
      setLocalizedText(meta, "review-history-meta", {
        created: this.formatTimestamp(review.createdAt),
        model: review.model ?? review.adapterId ?? "-",
      });
      row.append(heading, meta);
      if (review.reason) {
        const reason = this.viewWindow.document.createElement("p");
        reason.className = "review-history-reason";
        reason.textContent = review.reason;
        row.append(reason);
      }
      if (review.revisionCandidateID) {
        const revisionIndex = entry.candidates.findIndex(
          ({ id }) => id === review.revisionCandidateID,
        );
        if (revisionIndex >= 0) {
          const revision = this.viewWindow.document.createElement("button");
          revision.type = "button";
          revision.className = "review-history-revision";
          setLocalizedText(revision, "review-history-open-revision", {
            index: revisionIndex + 1,
          });
          revision.addEventListener("click", () => {
            if (!this.confirmDiscardDraft()) return;
            this.selectCandidate(review.revisionCandidateID);
          });
          row.append(revision);
        }
      }
      return row;
    });
    this.elements.reviewHistory.replaceChildren(...rows);
  }

  private formatTimestamp(value: string): string {
    const date = new Date(value);
    return Number.isNaN(date.getTime()) ? value : date.toLocaleString();
  }

  private async loadImage(entryID: string): Promise<void> {
    const requestID = ++this.imageRequestID;
    this.elements.formulaImage.removeAttribute("src");
    this.elements.imageState.hidden = false;
    setLocalizedText(this.elements.imageState, "review-image-loading");
    try {
      const image = await this.api.readImage(entryID);
      if (
        this.disposed ||
        requestID !== this.imageRequestID ||
        entryID !== this.currentEntryID
      ) {
        return;
      }
      this.elements.formulaImage.src = image.dataURL;
      this.elements.imageState.hidden = true;
    } catch (error) {
      if (requestID !== this.imageRequestID) return;
      setLocalizedText(this.elements.imageState, "review-image-error");
      this.showError(error);
    }
  }

  private schedulePreview(): void {
    if (this.previewTimer !== undefined) {
      this.viewWindow.clearTimeout(this.previewTimer);
    }
    this.previewTimer = this.viewWindow.setTimeout(() => {
      this.previewTimer = undefined;
      this.renderPreview();
    }, PREVIEW_DELAY_MS);
  }

  private renderPreview(): void {
    const latex = this.editorText.trim();
    this.elements.preview.replaceChildren();
    this.elements.previewError.hidden = true;
    this.previewValid = false;
    if (latex) {
      try {
        const markup = renderLatexToString(latex, { throwOnError: true });
        const range = this.viewWindow.document.createRange();
        range.selectNodeContents(this.elements.preview);
        this.elements.preview.replaceChildren(
          range.createContextualFragment(markup),
        );
        range.detach();
        this.previewValid = true;
      } catch (error) {
        this.elements.previewError.hidden = false;
        this.elements.previewError.textContent = toError(error).message;
      }
    } else {
      this.elements.previewError.hidden = false;
      setLocalizedText(this.elements.previewError, "review-invalid");
    }
    this.updateDraftState();
    this.updateActionState();
  }

  private async copy(): Promise<void> {
    const entry = this.currentEntry;
    const candidateID = this.currentCandidateID;
    if (!entry || !candidateID) return;
    const dirty = this.hasUnsavedDraft;
    if (dirty) {
      if (
        !this.viewWindow.confirm(await localize("review-copy-dirty-warning"))
      ) {
        return;
      }
    } else if (shouldWarnBeforeFormulaCopy(entry.status)) {
      if (
        !this.viewWindow.confirm(
          await localize("review-copy-unapproved-warning"),
        )
      ) {
        return;
      }
    }
    await this.perform(async (isCurrent) => {
      await this.api.copyCandidate(
        entry.id,
        candidateID,
        dirty ? this.editorText : undefined,
      );
      if (isCurrent()) {
        setLocalizedText(
          this.elements.actionStatus,
          dirty ? "review-copy-dirty-success" : "review-copy-success",
        );
      }
    });
  }

  private async copyImage(): Promise<void> {
    const entry = this.currentEntry;
    if (!entry) return;
    await this.perform(async (isCurrent) => {
      await this.api.copyImage(entry.id);
      if (isCurrent()) {
        setLocalizedText(
          this.elements.actionStatus,
          "review-copy-image-success",
        );
      }
    });
  }

  private async saveAndApprove(): Promise<void> {
    const entry = this.currentEntry;
    const candidateID = this.currentCandidateID;
    if (
      !entry ||
      !candidateID ||
      !this.previewValid ||
      entry.status === "stale"
    ) {
      return;
    }
    await this.perform(async (isCurrent) => {
      const updated = await this.api.saveAndApprove({
        candidateID,
        entryID: entry.id,
        expectedImageIdentity: entry.imageIdentity,
        expectedRevision: entry.revision,
        latex: this.editorText,
      });
      if (!isCurrent()) return;
      this.applyActionResult(updated);
      setLocalizedText(this.elements.actionStatus, "review-approved-success");
    });
  }

  private async saveDraft(): Promise<void> {
    const entry = this.currentEntry;
    const candidateID = this.currentCandidateID;
    if (
      !entry ||
      !candidateID ||
      !this.previewValid ||
      !this.hasUnsavedDraft ||
      this.externalConflict ||
      entry.status === "stale"
    ) {
      return;
    }
    await this.perform(async (isCurrent) => {
      const updated = await this.api.saveDraft({
        candidateID,
        entryID: entry.id,
        expectedImageIdentity: entry.imageIdentity,
        expectedRevision: entry.revision,
        latex: this.editorText,
      });
      if (!isCurrent()) return;
      this.applyActionResult(updated);
      setLocalizedText(this.elements.actionStatus, "review-draft-saved");
    });
  }

  private resetDraft(): void {
    if (this.externalConflict) {
      const current = this.allEntries.find(
        ({ id }) => id === this.currentEntryID,
      );
      this.externalConflict = false;
      this.conflictedEntry = undefined;
      if (current) {
        this.renderQueue(current.id);
      } else {
        this.currentEntryID = undefined;
        this.currentCandidateID = undefined;
        this.renderQueue();
      }
      setLocalizedText(this.elements.actionStatus, "review-draft-reset");
      return;
    }
    const candidate = this.currentEntry?.candidates.find(
      ({ id }) => id === this.currentCandidateID,
    );
    if (!candidate) return;
    this.externalConflict = false;
    this.setEditorText(candidate.latex);
    setLocalizedText(this.elements.actionStatus, "review-draft-reset");
  }

  private async batchRecognizeSelected(): Promise<void> {
    if (!this.confirmDiscardDraft()) return;
    const selected = this.getSelectedRecognitionTargets();
    const profileID = this.getSelectedProviderID("recognition");
    const profile = this.providerProfiles.find(({ id }) => id === profileID);
    if (!selected.length || !profileID || !profile) return;

    const controller = new this.viewWindow.AbortController();
    this.batchRecognitionController = controller;
    this.setBusy(true);
    this.clearError();
    let cancelled = false;
    let fatalError: unknown;
    let started = false;
    let summary: FormulaLatexBatchSummary | undefined;
    try {
      summary = await this.api.recognizeFormulae(
        selected.map(({ attachmentKey, libraryID, resultID }) => ({
          attachmentKey,
          libraryID,
          resultID,
        })),
        {
          confirmRequests: async ({ total }) =>
            this.viewWindow.confirm(
              await localize("review-batch-recognize-confirm", {
                count: total,
                model: profile.model,
                profile: profile.displayName,
              }),
            ),
          onProgress: (progress) => {
            if (this.disposed) return;
            if (progress.phase === "recognizing") started = true;
            this.renderBatchRecognitionProgress(progress);
          },
          profileID,
          signal: controller.signal,
        },
      );
    } catch (error) {
      if (isCancellationError(error) || controller.signal.aborted) {
        cancelled = true;
      } else {
        fatalError = error;
      }
    } finally {
      if (this.batchRecognitionController === controller) {
        this.batchRecognitionController = undefined;
      }
      this.setBusy(false);
    }

    if (started || summary) {
      await this.refresh(false);
    }
    if (fatalError !== undefined) {
      this.showError(fatalError);
    } else if (summary) {
      const failure = summary.representativeFailure;
      setLocalizedText(
        this.elements.actionStatus,
        failure
          ? "review-batch-recognize-result-with-reason"
          : "review-batch-recognize-result",
        {
          failed: summary.failed,
          ...(failure ? { reason: failure.message } : {}),
          succeeded: summary.succeeded,
          total: summary.total,
        },
      );
    } else if (cancelled) {
      setLocalizedText(
        this.elements.actionStatus,
        "review-batch-recognize-cancelled",
      );
    }
  }

  private renderBatchRecognitionProgress(
    progress: FormulaLatexBatchProgress,
  ): void {
    if (progress.phase === "scanning") {
      setLocalizedText(
        this.elements.actionStatus,
        "review-batch-recognize-scanning",
      );
      return;
    }
    setLocalizedText(
      this.elements.actionStatus,
      "review-batch-recognize-progress",
      {
        completed: progress.completed,
        failed: progress.failed,
        succeeded: progress.succeeded,
        total: progress.total,
      },
    );
  }

  private async batchApproveVisible(): Promise<void> {
    if (!this.confirmDiscardDraft()) return;
    const targets = this.getBatchApprovalTargets();
    if (!targets.length) return;
    if (
      !this.viewWindow.confirm(
        await localize("review-batch-approve-confirm", {
          count: targets.length,
        }),
      )
    ) {
      return;
    }

    this.setBusy(true);
    this.setDecisionBusy(true);
    this.clearError();
    let approved = 0;
    let failed = 0;
    try {
      for (const { candidate, entry } of targets) {
        try {
          const updated = await this.api.saveAndApprove({
            candidateID: candidate.id,
            entryID: entry.id,
            expectedImageIdentity: entry.imageIdentity,
            expectedRevision: entry.revision,
            latex: candidate.latex,
          });
          this.mergeUpdate({
            entry: updated,
            entryID: updated.id,
            generation: updated.sourceGeneration,
            kind: "upsert",
          });
          approved++;
        } catch {
          failed++;
        }
      }
      this.rebuildDocumentOrdinals();
      this.renderQueue();
      setLocalizedText(
        this.elements.actionStatus,
        "review-batch-approve-result",
        { approved, failed },
      );
    } finally {
      this.setDecisionBusy(false);
      this.setBusy(false);
      this.updateActionState();
    }
  }

  private async reject(): Promise<void> {
    const entry = this.currentEntry;
    const candidateID = this.currentCandidateID;
    if (!entry || !candidateID || entry.status === "stale") return;
    if (!this.viewWindow.confirm(await localize("review-reject-confirm")))
      return;
    await this.perform(async (isCurrent) => {
      const updated = await this.api.reject({
        candidateID,
        entryID: entry.id,
        expectedImageIdentity: entry.imageIdentity,
        expectedRevision: entry.revision,
      });
      if (!isCurrent()) return;
      this.applyActionResult(updated);
      setLocalizedText(this.elements.actionStatus, "review-rejected-success");
    });
  }

  private async requestRecognition(): Promise<void> {
    const entry = this.currentEntry;
    if (!entry) return;
    if (
      !this.viewWindow.confirm(await localize("review-provider-disclosure"))
    ) {
      return;
    }
    await this.perform(async (isCurrent) => {
      const updated = await this.api.requestIndependentRecognition({
        entryID: entry.id,
        expectedImageIdentity: entry.imageIdentity,
        expectedRevision: entry.revision,
        ...(entry.status === "unrecognized"
          ? {}
          : {
              operationNonce: createRecognitionOperationNonce(this.viewWindow),
            }),
        profileID: this.getSelectedProviderID("recognition"),
      });
      if (!isCurrent()) return;
      this.applyActionResult(updated);
      setLocalizedText(
        this.elements.actionStatus,
        "review-recognition-success",
      );
    });
  }

  private async requestModelReview(): Promise<void> {
    const entry = this.currentEntry;
    const candidateID = this.currentCandidateID;
    if (!entry || !candidateID || entry.status === "stale") return;
    if (
      !this.viewWindow.confirm(await localize("review-provider-disclosure"))
    ) {
      return;
    }
    await this.perform(async (isCurrent) => {
      const updated = await this.api.requestModelReview({
        candidateID,
        entryID: entry.id,
        expectedImageIdentity: entry.imageIdentity,
        expectedRevision: entry.revision,
        profileID: this.getSelectedProviderID("review"),
      });
      if (!isCurrent()) return;
      this.applyActionResult(updated);
      setLocalizedText(
        this.elements.actionStatus,
        "review-model-review-success",
      );
    });
  }

  private applyActionResult(updated: FormulaReviewQueueEntry): void {
    const applied = this.mergeUpdate({
      entry: updated,
      entryID: updated.id,
      generation: updated.sourceGeneration,
      kind: "upsert",
    });
    const current = this.allEntries.find(({ id }) => id === updated.id);
    if (!applied && current?.sourceGeneration !== updated.sourceGeneration) {
      return;
    }
    this.rebuildDocumentOrdinals();
    this.externalConflict = false;
    this.conflictedEntry = undefined;
    this.renderQueue(updated.id);
  }

  private receiveExternalUpdate(event: FormulaReviewUpdateEvent): void {
    const isCurrent = event.entryID === this.currentEntryID;
    const isOwnedActionUpdate =
      isCurrent &&
      event.kind === "upsert" &&
      this.decisionBusy &&
      this.activeActionEntryID === event.entryID;
    if (isOwnedActionUpdate) {
      this.pendingActionUpdates.push(event);
      return;
    }
    const preserveDraft = this.hasUnsavedDraft || this.externalConflict;
    const previousCurrent = isCurrent ? this.currentEntry : undefined;
    if (!this.mergeUpdate(event)) return;
    if (isCurrent) this.invalidatePendingAction();
    this.rebuildDocumentOrdinals();
    if (isCurrent && preserveDraft) {
      this.conflictedEntry ??= previousCurrent;
      this.externalConflict = true;
      this.renderQueue(this.currentEntryID, { preserveWorkspace: true });
      setLocalizedText(
        this.elements.actionStatus,
        "review-external-update-conflict",
      );
      this.updateDraftState();
      return;
    }
    if (
      !isCurrent &&
      event.kind === "upsert" &&
      this.patchVisibleExternalUpdate(event.entry)
    ) {
      return;
    }
    this.renderQueue(this.currentEntryID, {
      preserveWorkspace: preserveDraft,
    });
  }

  private mergeSnapshot(snapshot: FormulaReviewSnapshot): boolean {
    this.highestSourceGeneration = Math.max(
      this.highestSourceGeneration,
      snapshot.snapshotGeneration,
    );
    const currentEntryID = this.currentEntryID;
    const previousCurrent = this.currentEntry;
    let currentChanged = false;
    for (const tombstone of snapshot.tombstones) {
      const applied = this.mergeUpdate({
        entryID: tombstone.entryID,
        generation: tombstone.generation,
        kind: "delete",
      });
      currentChanged ||= applied && tombstone.entryID === currentEntryID;
    }
    for (const entry of snapshot.entries) {
      const applied = this.mergeUpdate({
        entry,
        entryID: entry.id,
        generation: entry.sourceGeneration,
        kind: "upsert",
      });
      currentChanged ||= applied && entry.id === currentEntryID;
    }
    if (currentChanged) this.conflictedEntry ??= previousCurrent;
    this.rebuildDocumentOrdinals();
    return currentChanged;
  }

  private mergeUpdate(event: FormulaReviewUpdateEvent): boolean {
    this.highestSourceGeneration = Math.max(
      this.highestSourceGeneration,
      event.generation,
    );
    const index = this.allEntries.findIndex(({ id }) => id === event.entryID);
    const current = index >= 0 ? this.allEntries[index] : undefined;
    const tombstoneGeneration = this.tombstoneGenerations.get(event.entryID);
    if (!shouldApplyFormulaReviewUpdate(current, tombstoneGeneration, event)) {
      return false;
    }
    if (event.kind === "upsert") {
      if (index >= 0) this.allEntries[index] = event.entry;
      else this.allEntries.push(event.entry);
      if (
        tombstoneGeneration !== undefined &&
        event.generation > tombstoneGeneration
      ) {
        this.tombstoneGenerations.delete(event.entryID);
      }
    } else {
      if (index >= 0) this.allEntries.splice(index, 1);
      this.tombstoneGenerations.set(event.entryID, event.generation);
    }
    return true;
  }

  private rebuildDocumentOrdinals(): void {
    this.documentOrdinals = buildFormulaReviewDocumentOrdinals(this.allEntries);
  }

  private patchVisibleExternalUpdate(
    updated: FormulaReviewQueueEntry,
  ): boolean {
    if (
      this.searchQuery.trim() ||
      (this.activeFilter !== "all" && this.activeFilter !== "pending")
    ) {
      return false;
    }
    const item = this.elements.queueList.querySelector<HTMLElement>(
      `[data-entry-id="${cssEscape(updated.id)}"]`,
    );
    const row = item?.closest<HTMLElement>(".review-queue-row");
    const filteredIndex = this.filteredEntries.findIndex(
      ({ id }) => id === updated.id,
    );
    if (!row || filteredIndex < 0) return false;
    this.filteredEntries[filteredIndex] = updated;
    row.replaceWith(this.createQueueItem(updated));
    this.reconcileRecognitionSelection();
    this.updateActionState();
    return true;
  }

  private navigate(direction: -1 | 1): void {
    const visibleButtons = this.getVisibleQueueButtons();
    const currentIndex = visibleButtons.findIndex(
      ({ dataset }) => dataset.entryId === this.currentEntryID,
    );
    if (currentIndex < 0) return;
    const entryID = visibleButtons[currentIndex + direction]?.dataset.entryId;
    if (entryID) this.selectEntry(entryID, true);
  }

  private getVisibleQueueButtons(): HTMLButtonElement[] {
    return Array.from(
      this.elements.queueList.querySelectorAll(".review-queue-item"),
      (item) => item as HTMLButtonElement,
    ).filter((item) => !item.closest("[hidden]"));
  }

  private handleQueueKeydown(event: KeyboardEvent): void {
    if (event.altKey || event.ctrlKey || event.metaKey || event.shiftKey)
      return;
    const button = (event.target as HTMLElement | null)?.closest(
      ".review-queue-item",
    ) as HTMLButtonElement | null;
    if (!button || !this.elements.queueList.contains(button)) return;
    const visibleButtons = this.getVisibleQueueButtons();
    const currentIndex = visibleButtons.indexOf(button);
    if (currentIndex < 0) return;
    let nextIndex: number | undefined;
    if (event.key === "ArrowUp") nextIndex = currentIndex - 1;
    else if (event.key === "ArrowDown") nextIndex = currentIndex + 1;
    else if (event.key === "Home") nextIndex = 0;
    else if (event.key === "End") nextIndex = visibleButtons.length - 1;
    if (nextIndex === undefined) return;
    const nextButton = visibleButtons[nextIndex];
    const entry = this.filteredEntries.find(
      ({ id }) => id === nextButton?.dataset.entryId,
    );
    if (!entry || !nextButton) return;
    event.preventDefault();
    this.selectEntry(entry.id, true);
    if (this.currentEntryID === entry.id) {
      nextButton.focus();
    }
  }

  private focusRequestedEntry(entryID: string): void {
    const requested = this.allEntries.find(({ id }) => id === entryID);
    if (!requested) {
      void this.refresh(false);
      return;
    }
    if (requested.id !== this.currentEntryID && !this.confirmDiscardDraft()) {
      return;
    }
    this.prepareExternalFocus(requested);
    this.renderQueue(entryID, {
      preserveWorkspace:
        requested.id === this.currentEntryID && this.hasUnsavedDraft,
    });
  }

  private prepareExternalFocus(entry: FormulaReviewQueueEntry): void {
    if (
      !filterFormulaReviewQueue(this.allEntries, this.activeFilter).some(
        ({ id }) => id === entry.id,
      )
    ) {
      this.activeFilter = "all";
      this.elements.statusFilter.value = "all";
    }
    const documentKey = getFormulaReviewDocumentKey(entry);
    if (
      this.activeDocumentKey !== FORMULA_REVIEW_ALL_DOCUMENTS &&
      this.activeDocumentKey !== documentKey
    ) {
      this.activeDocumentKey = documentKey;
    }
    if (
      this.searchQuery &&
      !searchFormulaReviewQueue([entry], this.searchQuery, this.allEntries)
        .length
    ) {
      this.cancelReviewSearch();
      this.searchQuery = "";
      this.elements.queueSearch.value = "";
    }
    this.expandEntryPath(entry);
  }

  private expandEntryPath(entry: FormulaReviewQueueEntry): void {
    this.userExpandedDocumentKeys.add(getFormulaReviewDocumentKey(entry));
    this.userExpandedAttachmentKeys.add(getFormulaReviewAttachmentKey(entry));
    this.userExpandedPageKeys.add(getFormulaReviewPageKey(entry));
  }

  private updateActionState(): void {
    const entry = this.currentEntry;
    const candidate = Boolean(this.currentCandidateID);
    const stale = entry?.status === "stale";
    const actionBusy = this.busy || this.decisionBusy;
    const dirty = this.hasUnsavedDraft;
    const recognitionProfile = this.getSelectedProviderID("recognition");
    const reviewProfile = this.getSelectedProviderID("review");
    const visibleButtons = this.getVisibleQueueButtons();
    const visibleEntryIndex = visibleButtons.findIndex(
      ({ dataset }) => dataset.entryId === entry?.id,
    );
    this.elements.batchRecognize.disabled =
      actionBusy ||
      !recognitionProfile ||
      this.getSelectedRecognitionTargets().length === 0;
    this.elements.cancelRecognition.hidden = !this.batchRecognitionController;
    this.elements.cancelRecognition.disabled = false;
    this.elements.batchApprove.disabled =
      actionBusy || this.getBatchApprovalTargets().length === 0;
    this.elements.copy.disabled = actionBusy || !candidate;
    this.elements.copyImage.disabled = actionBusy || !entry;
    this.elements.reject.disabled = actionBusy || !candidate || stale;
    this.elements.requestRecognition.disabled =
      actionBusy || !entry || !recognitionProfile;
    this.elements.requestModelReview.disabled =
      actionBusy || !candidate || stale || !reviewProfile;
    this.elements.saveDraft.disabled =
      actionBusy ||
      !candidate ||
      stale ||
      !this.previewValid ||
      !dirty ||
      this.externalConflict;
    this.elements.resetDraft.disabled =
      actionBusy || (!dirty && !this.externalConflict);
    this.elements.saveApprove.disabled =
      actionBusy ||
      !candidate ||
      stale ||
      !this.previewValid ||
      this.externalConflict;
    this.elements.previous.disabled =
      actionBusy || !entry || visibleEntryIndex <= 0;
    this.elements.next.disabled =
      actionBusy ||
      !entry ||
      visibleEntryIndex < 0 ||
      visibleEntryIndex >= visibleButtons.length - 1;
    this.elements.staleWarning.hidden = !stale;
    if (stale)
      setLocalizedText(this.elements.staleWarning, "review-stale-warning");
    this.syncRecognitionCheckboxes();
    this.updateDraftState();
  }

  private updateDraftState(): void {
    if (this.externalConflict) {
      this.elements.draftState.dataset.state = "conflict";
      setLocalizedText(this.elements.draftState, "review-draft-conflict");
    } else if (this.hasUnsavedDraft) {
      this.elements.draftState.dataset.state = "dirty";
      setLocalizedText(this.elements.draftState, "review-draft-unsaved");
    } else {
      this.elements.draftState.dataset.state = "clean";
      setLocalizedText(this.elements.draftState, "review-draft-clean");
    }
  }

  private setEditorText(value: string): void {
    if (!this.editor) return;
    this.editor.dispatch({
      changes: { from: 0, to: this.editor.state.doc.length, insert: value },
    });
    this.renderPreview();
  }

  private confirmDiscardDraft(): boolean {
    if (!this.hasUnsavedDraft && !this.externalConflict) return true;
    return this.viewWindow.confirm(this.discardWarning);
  }

  private async perform(
    action: (isCurrent: () => boolean) => Promise<void>,
  ): Promise<void> {
    const entryID = this.currentEntryID;
    const candidateID = this.currentCandidateID;
    const editorRevision = this.editorRevision;
    const requestID = ++this.actionRequestID;
    this.activeActionEntryID = entryID;
    this.pendingActionUpdates = [];
    const isCurrent = () =>
      !this.disposed &&
      requestID === this.actionRequestID &&
      entryID === this.currentEntryID &&
      candidateID === this.currentCandidateID &&
      editorRevision === this.editorRevision;
    this.setDecisionBusy(true);
    this.clearError();
    try {
      await action(isCurrent);
    } catch (error) {
      if (isCurrent()) this.showError(error);
    } finally {
      if (requestID === this.actionRequestID) {
        const pendingUpdates = this.pendingActionUpdates;
        this.pendingActionUpdates = [];
        this.activeActionEntryID = undefined;
        this.setDecisionBusy(false);
        for (const event of pendingUpdates) this.receiveExternalUpdate(event);
        this.updateActionState();
      }
    }
  }

  private invalidatePendingAction(): void {
    this.actionRequestID++;
    this.activeActionEntryID = undefined;
    this.pendingActionUpdates = [];
    if (this.decisionBusy) {
      this.setDecisionBusy(false);
      this.updateActionState();
    }
  }

  private refreshProviderProfiles(): void {
    const previousID = this.elements.providerProfile.value;
    this.providerProfiles = this.api.getProviderProfiles();
    this.elements.providerProfile.replaceChildren();
    for (const profile of this.providerProfiles) {
      const option = this.viewWindow.document.createElement("option");
      option.value = profile.id;
      option.textContent = `${profile.displayName} · ${profile.model}`;
      this.elements.providerProfile.append(option);
    }
    const selected =
      this.providerProfiles.find(({ id }) => id === previousID) ??
      this.providerProfiles.find(({ active }) => active) ??
      this.providerProfiles[0];
    if (selected) {
      this.elements.providerProfile.value = selected.id;
      this.elements.providerProfile.disabled = false;
    } else {
      const option = this.viewWindow.document.createElement("option");
      option.value = "";
      setLocalizedText(option, "review-provider-none");
      this.elements.providerProfile.append(option);
      this.elements.providerProfile.value = "";
      this.elements.providerProfile.disabled = true;
    }
    this.updateActionState();
  }

  private getSelectedProviderID(
    role: "recognition" | "review",
  ): string | undefined {
    const selected = this.providerProfiles.find(
      ({ id }) => id === this.elements.providerProfile.value,
    );
    return selected?.roles.includes(role) ? selected.id : undefined;
  }

  private getBatchApprovalTargets(): Array<{
    candidate: FormulaReviewQueueEntry["candidates"][number];
    entry: FormulaReviewQueueEntry;
  }> {
    return this.filteredEntries.flatMap((entry) => {
      if (entry.status !== "provisional" && entry.status !== "needs-human") {
        return [];
      }
      const candidate = entry.candidates.find(
        ({ id }) => id === entry.selectedCandidateID,
      );
      return candidate ? [{ candidate, entry }] : [];
    });
  }

  private getVisibleRecognitionTargets(): FormulaReviewQueueEntry[] {
    return this.filteredEntries.filter((entry) =>
      this.isEntryAwaitingRecognition(entry),
    );
  }

  private isEntryAwaitingRecognition(entry: FormulaReviewQueueEntry): boolean {
    return entry.status === "unrecognized";
  }

  private getSelectedRecognitionTargets(): FormulaReviewQueueEntry[] {
    return this.getVisibleRecognitionTargets().filter(({ id }) =>
      this.selectedRecognitionEntryIDs.has(id),
    );
  }

  private reconcileRecognitionSelection(): void {
    const eligibleIDs = new Set(
      this.getVisibleRecognitionTargets().map(({ id }) => id),
    );
    for (const entryID of this.selectedRecognitionEntryIDs) {
      if (!eligibleIDs.has(entryID)) {
        this.selectedRecognitionEntryIDs.delete(entryID);
      }
    }
  }

  private syncRecognitionCheckboxes(): void {
    const eligible = this.getVisibleRecognitionTargets();
    const selected = this.getSelectedRecognitionTargets();
    const recognizing = Boolean(this.batchRecognitionController);
    this.elements.selectVisible.checked =
      eligible.length > 0 && selected.length === eligible.length;
    this.elements.selectVisible.indeterminate =
      selected.length > 0 && selected.length < eligible.length;
    this.elements.selectVisible.disabled =
      recognizing || this.busy || eligible.length === 0;
    setLocalizedText(this.elements.selectionCount, "review-selection-count", {
      count: selected.length,
    });
    const checkboxes = this.elements.queueList.querySelectorAll(
      ".review-queue-select",
    );
    for (let index = 0; index < checkboxes.length; index++) {
      const checkbox = checkboxes.item(index) as HTMLInputElement | null;
      if (!checkbox) continue;
      checkbox.checked = this.selectedRecognitionEntryIDs.has(
        checkbox.dataset.entryId ?? "",
      );
      checkbox.disabled = recognizing || this.busy;
    }
  }

  private handleShortcut(event: KeyboardEvent): void {
    if (event.defaultPrevented) return;
    if (event.altKey && event.key === "ArrowLeft") {
      event.preventDefault();
      this.navigate(-1);
      return;
    }
    if (event.altKey && event.key === "ArrowRight") {
      event.preventDefault();
      this.navigate(1);
      return;
    }
    if ((event.ctrlKey || event.metaKey) && event.key === "Enter") {
      if (!this.elements.saveApprove.disabled) {
        event.preventDefault();
        void this.saveAndApprove();
      }
      return;
    }
    if (
      (event.ctrlKey || event.metaKey) &&
      !event.shiftKey &&
      event.key.toLowerCase() === "s"
    ) {
      if (!this.elements.saveDraft.disabled) {
        event.preventDefault();
        void this.saveDraft();
      }
      return;
    }
    if (
      (event.ctrlKey || event.metaKey) &&
      event.shiftKey &&
      event.key.toLowerCase() === "c"
    ) {
      if (!this.elements.copy.disabled) {
        event.preventDefault();
        void this.copy();
      }
    }
  }

  private setBusy(busy: boolean): void {
    this.busy = busy;
    this.syncInteractionLock();
    this.elements.batchApprove.disabled = busy;
    this.elements.batchRecognize.disabled = busy;
    this.elements.refresh.disabled = busy;
    this.elements.documentFilter.disabled = busy;
    this.elements.statusFilter.disabled = busy;
    this.elements.providerProfile.disabled =
      busy || this.providerProfiles.length === 0;
    this.updateActionState();
  }

  private setDecisionBusy(busy: boolean): void {
    this.decisionBusy = busy;
    this.syncInteractionLock();
    const actionBusy = this.busy || this.decisionBusy;
    this.elements.batchApprove.disabled = actionBusy;
    this.elements.batchRecognize.disabled = actionBusy;
    this.elements.copy.disabled = actionBusy;
    this.elements.copyImage.disabled = actionBusy;
    this.elements.reject.disabled = actionBusy;
    this.elements.resetDraft.disabled = actionBusy;
    this.elements.requestRecognition.disabled = actionBusy;
    this.elements.requestModelReview.disabled = actionBusy;
    this.elements.saveDraft.disabled = actionBusy;
    this.elements.saveApprove.disabled = actionBusy;
    this.updateActionState();
  }

  private syncInteractionLock(): void {
    const actionBusy = this.busy || this.decisionBusy;
    if (this.editor) {
      this.editor.dispatch({
        effects: this.editorInteraction.reconfigure(
          createReviewEditorInteractionExtensions(actionBusy),
        ),
      });
    }
    this.elements.candidateSelect.disabled =
      actionBusy || this.currentEntry?.candidates.length === 0;
  }

  private setEntryLabel(
    element: HTMLElement,
    entry: FormulaReviewQueueEntry,
  ): void {
    const paper = normalizeFormulaPaperReference(entry.paperReference ?? "");
    const index = String(this.documentOrdinals.get(entry.id) ?? 1);
    setLocalizedText(
      element,
      paper ? "review-formula-reference" : "review-formula-reference-missing",
      paper ? { index, paper } : { index },
    );
    element.title = paper
      ? `Review #${index} · Paper ${paper}`
      : `Review #${index} · Paper reference not detected`;
  }

  private getEntryLatexSummary(entry: FormulaReviewQueueEntry): string {
    const candidate =
      entry.candidates.find(({ id }) => id === entry.selectedCandidateID) ??
      entry.candidates.at(-1);
    return candidate?.latex.trim().replace(/\s+/g, " ") ?? "";
  }

  private showError(error: unknown): void {
    this.elements.errorBanner.hidden = false;
    this.elements.errorBanner.textContent = toError(error).message;
  }

  private clearError(): void {
    this.elements.errorBanner.hidden = true;
    this.elements.errorBanner.textContent = "";
  }

  private createStatusBadge(
    status: FormulaReviewQueueEntry["status"],
  ): HTMLElement {
    const badge = this.viewWindow.document.createElement("span");
    badge.className = "review-status";
    this.setStatusBadge(badge, status);
    return badge;
  }

  private setStatusBadge(
    badge: HTMLElement,
    status: FormulaReviewQueueEntry["status"],
  ): void {
    badge.dataset.status = status;
    setLocalizedText(badge, `review-status-${status}`);
  }

  private get currentEntry(): FormulaReviewQueueEntry | undefined {
    return (
      this.allEntries.find(({ id }) => id === this.currentEntryID) ??
      (this.externalConflict && this.conflictedEntry?.id === this.currentEntryID
        ? this.conflictedEntry
        : undefined)
    );
  }

  private get editorText(): string {
    return this.editor?.state.doc.toString() ?? "";
  }

  private get hasUnsavedDraft(): boolean {
    const candidate = this.currentEntry?.candidates.find(
      ({ id }) => id === this.currentCandidateID,
    );
    return Boolean(candidate && candidate.latex !== this.editorText);
  }
}

function collectElements(document: Document): ReviewElements {
  return {
    actionStatus: requireElement(document, "action-status"),
    batchApprove: requireElement(document, "batch-approve"),
    batchRecognize: requireElement(document, "batch-recognize"),
    candidateList: requireElement(document, "candidate-list"),
    candidateMeta: requireElement(document, "candidate-meta"),
    candidateSelect: requireElement(document, "candidate-select"),
    cancelRecognition: requireElement(document, "cancel-recognition"),
    caseView: requireElement(document, "case-view"),
    copy: requireElement(document, "copy"),
    copyImage: requireElement(document, "copy-image"),
    documentFilter: requireElement(document, "document-filter"),
    documentTitle: requireElement(document, "document-title"),
    draftState: requireElement(document, "draft-state"),
    editorHost: requireElement(document, "latex-editor"),
    emptyState: requireElement(document, "empty-state"),
    errorBanner: requireElement(document, "error-banner"),
    formulaImage: requireElement(document, "formula-image"),
    imageState: requireElement(document, "image-state"),
    next: requireElement(document, "next"),
    openSource: requireElement(document, "open-source"),
    previous: requireElement(document, "previous"),
    preview: requireElement(document, "latex-preview"),
    previewError: requireElement(document, "preview-error"),
    providerProfile: requireElement(document, "provider-profile"),
    queueCount: requireElement(document, "queue-count"),
    queueList: requireElement(document, "queue-list"),
    queueResizer: requireElement(document, "queue-resizer"),
    queueSearch: requireElement(document, "queue-search"),
    refresh: requireElement(document, "refresh"),
    reject: requireElement(document, "reject"),
    resetDraft: requireElement(document, "reset-draft"),
    reviewHistory: requireElement(document, "review-history"),
    reviewHistoryCount: requireElement(document, "review-history-count"),
    requestModelReview: requireElement(document, "request-model-review"),
    requestRecognition: requireElement(document, "request-recognition"),
    saveApprove: requireElement(document, "save-approve"),
    saveDraft: requireElement(document, "save-draft"),
    selectVisible: requireElement(document, "select-visible"),
    selectionCount: requireElement(document, "selection-count"),
    sourceCaption: requireElement(document, "source-caption"),
    sourceMeta: requireElement(document, "source-meta"),
    staleWarning: requireElement(document, "stale-warning"),
    statusBadge: requireElement(document, "status-badge"),
    statusFilter: requireElement(document, "status-filter"),
  };
}

function requireElement<ElementType extends HTMLElement>(
  document: Document,
  id: string,
): ElementType {
  const element = document.getElementById(id);
  if (!element) throw new Error(`Formula review markup is missing #${id}`);
  return element as ElementType;
}

function resolveFormulaReviewApi(): FormulaReviewApi | undefined {
  const registry = Zotero as typeof Zotero & Record<string, unknown>;
  const instance = registry[config.addonInstance] as
    | FormulaReviewAddon
    | undefined;
  return instance?.api?.formulaReview;
}

function setLocalizedText(
  element: HTMLElement,
  messageID: string,
  args?: Record<string, number | string>,
): void {
  const localization = getLocalization();
  if (localization) {
    localization.setAttributes(element, `${L10N_PREFIX}${messageID}`, args);
  } else {
    void localize(messageID, args).then((text) => {
      element.textContent = text;
    });
  }
}

async function localize(
  messageID: string,
  args?: Record<string, number | string>,
): Promise<string> {
  try {
    return (
      (await getLocalization()?.formatValue(
        `${L10N_PREFIX}${messageID}`,
        args,
      )) ?? messageID
    );
  } catch {
    return messageID;
  }
}

function getLocalization(): ReviewLocalization | undefined {
  return (document.l10n as unknown as ReviewLocalization | null) ?? undefined;
}

function cssEscape(value: string): string {
  return typeof CSS !== "undefined" && typeof CSS.escape === "function"
    ? CSS.escape(value)
    : value.replace(/[^a-zA-Z0-9_-]/g, "\\$&");
}

function toError(value: unknown): Error {
  return value instanceof Error ? value : new Error(String(value));
}

function getFormulaReviewErrorGeneration(value: unknown): number | undefined {
  if (typeof value !== "object" || value === null) return undefined;
  const generation = (value as { sourceGeneration?: unknown }).sourceGeneration;
  return typeof generation === "number" && Number.isSafeInteger(generation)
    ? generation
    : undefined;
}

function createRecognitionOperationNonce(viewWindow: Window): string {
  const randomUUID = (
    viewWindow.crypto as Crypto & { randomUUID?: () => string }
  ).randomUUID;
  return randomUUID
    ? randomUUID.call(viewWindow.crypto)
    : `${Date.now()}-${Math.random().toString(36).slice(2)}`;
}

function start(): void {
  const api = resolveFormulaReviewApi();
  if (!api) {
    const state = document.getElementById("empty-state");
    if (state) setLocalizedText(state, "review-api-unavailable");
    return;
  }
  const view = new FormulaReviewView(window, api);
  window.addEventListener("unload", () => view.dispose(), { once: true });
  void view.start();
}

if (typeof window !== "undefined") {
  if (document.readyState === "loading") {
    document.addEventListener("DOMContentLoaded", start, { once: true });
  } else {
    start();
  }
}
