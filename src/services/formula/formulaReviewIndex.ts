import {
  isFormulaReviewEqualGenerationConflict,
  isFormulaReviewQueueStatus,
  normalizeFormulaPaperReference,
  shouldApplyFormulaReviewUpdate,
  type FormulaReviewCandidateView,
  type FormulaReviewImage,
  type FormulaReviewQueueEntry,
  type FormulaReviewSnapshot,
  type FormulaReviewUpdateEvent,
  type RejectFormulaReviewRequest,
  type RequestFormulaModelReview,
  type RequestFormulaRecognition,
  type SaveAndApproveFormulaReviewRequest,
  type SaveFormulaReviewDraftRequest,
} from "../../domain/formulaReview";
import type { FormulaCase } from "../../domain/formulaCases";
import type { Rect } from "../../domain/layout";
import {
  createZoteroFormulaReviewPlatform,
  type FormulaReviewPlatform,
} from "../../platform/zotero/formulaReview";
import { bytesToDataURL } from "../../utils/dataURL";
import { resolveAttachmentTitle } from "../../utils/attachmentTitle";
import type {
  FigureResultCommitEvent,
  FormulaRecognitionInput,
  StoredFigureResult,
  StoredFormulaCandidateAppendResult,
  StoredFormulaCaseResult,
  StoredFormulaDecisionResult,
} from "../results/figureResultStore";
import { FigureResultStore } from "../results/figureResultStore";
import type { FormulaLatexCoordinator } from "./formulaLatexCoordinator";
import type { FormulaProviderWorkflow } from "./formulaProviderWorkflow";

const ATTACHMENT_LOAD_CONCURRENCY = 4;

export interface FormulaReviewStore {
  appendFormulaCandidate(
    item: Zotero.Item,
    resultID: string,
    input: Parameters<FigureResultStore["appendFormulaCandidate"]>[2],
  ): Promise<StoredFormulaCandidateAppendResult | undefined>;
  approveFormulaCandidate(
    item: Zotero.Item,
    resultID: string,
    input: Parameters<FigureResultStore["approveFormulaCandidate"]>[2],
  ): Promise<StoredFormulaDecisionResult | undefined>;
  list(item: Zotero.Item): Promise<StoredFigureResult[]>;
  listFormulaCases(item: Zotero.Item): Promise<StoredFormulaCaseResult[]>;
  listIndexedAttachmentKeys(libraryID: number): Promise<string[]>;
  readFormulaCase(
    item: Zotero.Item,
    resultID: string,
  ): Promise<FormulaCase | undefined>;
  readFormulaRecognitionInput(
    item: Zotero.Item,
    resultID: string,
    signal?: AbortSignal,
  ): Promise<FormulaRecognitionInput | undefined>;
  rejectFormulaCandidate(
    item: Zotero.Item,
    resultID: string,
    input: Parameters<FigureResultStore["rejectFormulaCandidate"]>[2],
  ): Promise<StoredFormulaDecisionResult | undefined>;
  subscribeCommits?(
    listener: (event: FigureResultCommitEvent) => void,
  ): () => void;
}

interface FormulaReviewSource {
  attachment: Zotero.Item;
  formulaCase: FormulaCase;
  libraryName: string;
  result: StoredFigureResult;
}

type ReviewProviderWorkflow = Pick<
  FormulaProviderWorkflow,
  "recognize" | "review"
>;

type ReviewRecognitionCoordinator = Pick<
  FormulaLatexCoordinator,
  "recognize" | "review"
>;

interface OwnedReviewMutationState {
  commitSequence: number;
  depth: number;
  observedCommitSequence: number;
}

interface LoadedFormulaReviewAttachment {
  entries: Array<{
    entry: FormulaReviewQueueEntry;
    source: FormulaReviewSource;
  }>;
  status: "loaded";
}

interface FailedFormulaReviewAttachment {
  error: Error;
  status: "failed";
}

type FormulaReviewAttachmentLoad =
  | FailedFormulaReviewAttachment
  | LoadedFormulaReviewAttachment;

export class FormulaReviewLoadError extends Error {
  public readonly sourceGeneration: number;

  constructor(sourceGeneration: number, cause: unknown) {
    super(toError(cause).message);
    this.name = "FormulaReviewLoadError";
    this.sourceGeneration = sourceGeneration;
  }
}

export class FormulaReviewIndex {
  private readonly entries = new Map<string, FormulaReviewQueueEntry>();
  private readonly focusListeners = new Set<(entryID: string) => void>();
  private sourceGeneration = 0;
  private requestedEntryID?: string;
  private sources = new Map<string, FormulaReviewSource>();
  private readonly tombstones = new Map<string, number>();
  private readonly targetedRefreshes = new Set<string>();
  private readonly ownedMutations = new Map<string, OwnedReviewMutationState>();
  private readonly updateListeners = new Set<
    (event: FormulaReviewUpdateEvent) => void
  >();
  private readonly unsubscribeCommits?: () => void;

  constructor(
    private readonly resultStore: FormulaReviewStore = new FigureResultStore(),
    private readonly platform: FormulaReviewPlatform = createZoteroFormulaReviewPlatform(),
    private readonly providerWorkflow?: ReviewProviderWorkflow,
    private readonly recognitionCoordinator?: ReviewRecognitionCoordinator,
  ) {
    this.unsubscribeCommits = this.resultStore.subscribeCommits?.((event) => {
      const key = getAttachmentMutationKey(
        event.libraryID,
        event.attachmentKey,
      );
      const owned = this.ownedMutations.get(key);
      if (owned) {
        owned.commitSequence++;
        return;
      }
      this.scheduleAttachmentRefresh(event.libraryID, event.attachmentKey);
    });
  }

  public dispose(): void {
    this.unsubscribeCommits?.();
    this.focusListeners.clear();
    this.updateListeners.clear();
  }

  public async loadQueue(): Promise<FormulaReviewSnapshot> {
    const generation = this.nextGeneration();
    try {
      const libraries = this.platform
        .listLibraries()
        .sort((first, second) => first.name.localeCompare(second.name));
      const visibleLibraryIDs = new Set(libraries.map(({ id }) => id));
      for (const entry of [...this.entries.values()]) {
        if (!visibleLibraryIDs.has(entry.libraryID)) {
          this.applyUpdate({
            entryID: entry.id,
            generation,
            kind: "delete",
          });
        }
      }

      for (const library of libraries) {
        let attachmentKeys: string[];
        try {
          attachmentKeys = await this.resultStore.listIndexedAttachmentKeys(
            library.id,
          );
        } catch (error) {
          // A failed directory read is not evidence that its cases were deleted.
          this.platform.logError(toError(error));
          continue;
        }
        const indexed = new Set(attachmentKeys);
        for (const entry of [...this.entries.values()]) {
          if (
            entry.libraryID === library.id &&
            !indexed.has(entry.attachmentKey)
          ) {
            this.applyUpdate({
              entryID: entry.id,
              generation,
              kind: "delete",
            });
          }
        }
        const batches = await mapConcurrent(
          attachmentKeys,
          ATTACHMENT_LOAD_CONCURRENCY,
          (attachmentKey) =>
            this.loadAttachment(
              library.id,
              library.name,
              attachmentKey,
              generation,
            ),
        );
        for (const [index, loaded] of batches.entries()) {
          if (loaded.status === "failed") {
            this.platform.logError(loaded.error);
            continue;
          }
          this.reconcileAttachment(
            library.id,
            attachmentKeys[index],
            generation,
            loaded.entries,
          );
        }
      }
      return this.createSnapshot(generation);
    } catch (error) {
      throw new FormulaReviewLoadError(generation, error);
    }
  }

  public async refreshEntry(
    libraryID: number,
    attachmentKey: string,
    resultID: string,
  ): Promise<FormulaReviewQueueEntry | undefined> {
    const entryID = `${libraryID}:${attachmentKey}:${resultID}`;
    await this.refreshAttachment(libraryID, attachmentKey);
    return this.entries.get(entryID);
  }

  public async refreshAttachment(
    libraryID: number,
    attachmentKey: string,
  ): Promise<void> {
    const generation = this.nextGeneration();
    const libraryName =
      this.platform.listLibraries().find(({ id }) => id === libraryID)?.name ??
      String(libraryID);
    const loaded = await this.loadAttachment(
      libraryID,
      libraryName,
      attachmentKey,
      generation,
    );
    if (loaded.status === "failed") {
      throw new FormulaReviewLoadError(generation, loaded.error);
    }
    this.reconcileAttachment(
      libraryID,
      attachmentKey,
      generation,
      loaded.entries,
    );
  }

  public async readImage(entryID: string): Promise<FormulaReviewImage> {
    const source = this.requireSource(entryID);
    const bytes = await this.platform.readFile(source.result.imagePath);
    if (!bytes.byteLength) throw new Error("Formula review image is empty");
    return { dataURL: bytesToDataURL(bytes, "image/png") };
  }

  public async copyImage(entryID: string): Promise<void> {
    const source = this.requireSource(entryID);
    const bytes = await this.platform.readFile(source.result.imagePath);
    if (!bytes.byteLength) throw new Error("Formula review image is empty");
    this.platform.copyImage(bytes);
  }

  public async copyCandidate(
    entryID: string,
    candidateID: string,
    latexOverride?: string,
  ): Promise<void> {
    const source = this.requireSource(entryID);
    const formulaCase =
      (await this.resultStore.readFormulaCase(
        source.attachment,
        source.result.id,
      )) ?? source.formulaCase;
    const candidate = formulaCase.candidates.find(
      ({ id }) => id === candidateID,
    );
    if (!candidate) throw new Error("Formula review candidate is unavailable");
    this.platform.copyText(latexOverride ?? candidate.latex);
  }

  public async saveAndApprove(
    request: SaveAndApproveFormulaReviewRequest,
  ): Promise<FormulaReviewQueueEntry> {
    const source = this.requireSource(request.entryID);
    return this.withOwnedMutation(source, async () => {
      let formulaCase = await this.requireCurrentCase(source, request);
      const originalCandidate = formulaCase.candidates.find(
        ({ id }) => id === request.candidateID,
      );
      if (
        !originalCandidate ||
        originalCandidate.imageIdentity !== formulaCase.imageIdentity
      ) {
        throw new Error("Formula review candidate is unavailable or stale");
      }
      const latex = request.latex.trim();
      if (!latex) throw new Error("Formula LaTeX is empty");

      let candidateID = originalCandidate.id;
      if (latex !== originalCandidate.latex) {
        const appended = await this.resultStore.appendFormulaCandidate(
          source.attachment,
          source.result.id,
          {
            expectedImageIdentity: request.expectedImageIdentity,
            expectedRevision: request.expectedRevision,
            latex,
            source: "human-edit",
            supersedesCandidateId: originalCandidate.id,
          },
        );
        if (!appended) throw new Error("Formula result no longer exists");
        candidateID = appended.candidate.id;
        formulaCase = appended.formulaCase;
      }

      const decision = await this.resultStore.approveFormulaCandidate(
        source.attachment,
        source.result.id,
        {
          candidateId: candidateID,
          expectedImageIdentity: request.expectedImageIdentity,
          expectedRevision: formulaCase.revision,
        },
      );
      if (!decision) throw new Error("Formula result no longer exists");
      return this.refreshCommittedEntry(request.entryID, source);
    });
  }

  public async saveDraft(
    request: SaveFormulaReviewDraftRequest,
  ): Promise<FormulaReviewQueueEntry> {
    const source = this.requireSource(request.entryID);
    return this.withOwnedMutation(source, async () => {
      const formulaCase = await this.requireCurrentCase(source, request);
      const originalCandidate = formulaCase.candidates.find(
        ({ id }) => id === request.candidateID,
      );
      if (
        !originalCandidate ||
        originalCandidate.imageIdentity !== formulaCase.imageIdentity
      ) {
        throw new Error("Formula review candidate is unavailable or stale");
      }
      const latex = request.latex.trim();
      if (!latex) throw new Error("Formula LaTeX is empty");
      if (latex === originalCandidate.latex) {
        const current = { ...source, formulaCase };
        this.sources.set(request.entryID, current);
        const entry = this.entries.get(request.entryID);
        if (!entry) throw new Error("Formula result no longer exists");
        return entry;
      }
      const appended = await this.resultStore.appendFormulaCandidate(
        source.attachment,
        source.result.id,
        {
          expectedImageIdentity: request.expectedImageIdentity,
          expectedRevision: request.expectedRevision,
          latex,
          source: "human-edit",
          supersedesCandidateId: originalCandidate.id,
        },
      );
      if (!appended) throw new Error("Formula result no longer exists");
      return this.refreshCommittedEntry(request.entryID, source);
    });
  }

  public async reject(
    request: RejectFormulaReviewRequest,
  ): Promise<FormulaReviewQueueEntry> {
    const source = this.requireSource(request.entryID);
    return this.withOwnedMutation(source, async () => {
      await this.requireCurrentCase(source, request);
      const decision = await this.resultStore.rejectFormulaCandidate(
        source.attachment,
        source.result.id,
        {
          candidateId: request.candidateID,
          expectedImageIdentity: request.expectedImageIdentity,
          expectedRevision: request.expectedRevision,
          ...(request.reason?.trim() ? { reason: request.reason.trim() } : {}),
        },
      );
      if (!decision) throw new Error("Formula result no longer exists");
      return this.refreshCommittedEntry(request.entryID, source);
    });
  }

  public async openSource(entryID: string): Promise<void> {
    const source = this.requireSource(entryID);
    await this.platform.openPdf(
      source.attachment.id,
      source.result.pageIndex,
      source.result.rect,
    );
  }

  public async requestIndependentRecognition(
    request: RequestFormulaRecognition,
  ): Promise<FormulaReviewQueueEntry> {
    const source = this.requireSource(request.entryID);
    return this.withOwnedMutation(source, async () => {
      const force = source.formulaCase.status !== "unrecognized";
      if (force && !request.operationNonce?.trim()) {
        throw new Error("Formula re-recognition requires an operation nonce");
      }
      if (source.formulaCase.status === "unrecognized") {
        const input = await this.resultStore.readFormulaRecognitionInput(
          source.attachment,
          source.result.id,
        );
        if (!input) throw new Error("Formula result no longer exists");
        if (input.imageIdentity !== request.expectedImageIdentity) {
          throw new Error("Formula image changed during review");
        }
        if (input.caseRevision !== undefined) {
          throw new Error("Formula case changed during review");
        }
      } else {
        await this.requireCurrentCase(source, request);
      }
      if (this.recognitionCoordinator) {
        await this.recognitionCoordinator.recognize(
          source.attachment,
          source.result,
          {
            force,
            ...(request.operationNonce
              ? { operationNonce: request.operationNonce }
              : {}),
            ...(request.profileID ? { profileID: request.profileID } : {}),
          },
        );
        return this.refreshCommittedEntry(request.entryID, source);
      }
      const workflow = this.requireProviderWorkflow();
      await workflow.recognize(source.attachment, source.result.id, {
        ...(source.formulaCase.status === "unrecognized"
          ? {}
          : { expectedRevision: request.expectedRevision }),
        ...(request.profileID ? { profileID: request.profileID } : {}),
      });
      return this.refreshCommittedEntry(request.entryID, source);
    });
  }

  public async requestModelReview(
    request: RequestFormulaModelReview,
  ): Promise<FormulaReviewQueueEntry> {
    const source = this.requireSource(request.entryID);
    return this.withOwnedMutation(source, async () => {
      await this.requireCurrentCase(source, request);
      const reviewRequest = {
        candidateID: request.candidateID,
        expectedImageIdentity: request.expectedImageIdentity,
        expectedRevision: request.expectedRevision,
        ...(request.profileID ? { profileID: request.profileID } : {}),
        resultID: source.result.id,
      };
      if (this.recognitionCoordinator) {
        await this.recognitionCoordinator.review(
          source.attachment,
          reviewRequest,
        );
      } else {
        await this.requireProviderWorkflow().review(
          source.attachment,
          reviewRequest,
        );
      }
      return this.refreshCommittedEntry(request.entryID, source);
    });
  }

  public getRequestedEntryID(): string | undefined {
    return this.requestedEntryID;
  }

  public requestFocus(entryID: string): void {
    const normalized = entryID.trim();
    if (!normalized) return;
    this.requestedEntryID = normalized;
    for (const listener of this.focusListeners) listener(normalized);
  }

  public subscribeFocus(listener: (entryID: string) => void): () => void {
    this.focusListeners.add(listener);
    return () => this.focusListeners.delete(listener);
  }

  public subscribeUpdates(
    listener: (event: FormulaReviewUpdateEvent) => void,
  ): () => void {
    this.updateListeners.add(listener);
    return () => this.updateListeners.delete(listener);
  }

  private async loadAttachment(
    libraryID: number,
    libraryName: string,
    attachmentKey: string,
    generation: number,
  ): Promise<FormulaReviewAttachmentLoad> {
    try {
      const attachment = await this.platform.getAttachment(
        libraryID,
        attachmentKey,
      );
      if (!attachment || !attachment.isPDFAttachment()) {
        return { entries: [], status: "loaded" };
      }
      const records = await this.resultStore.listFormulaCases(attachment);
      const entries: LoadedFormulaReviewAttachment["entries"] = [];
      for (const { formulaCase, result } of records) {
        if (!isFormulaReviewQueueStatus(formulaCase.status)) {
          continue;
        }
        const entryID = `${libraryID}:${attachment.key}:${result.id}`;
        const source = { attachment, formulaCase, libraryName, result };
        entries.push({
          entry: this.createEntry(entryID, source, generation),
          source,
        });
      }
      return { entries, status: "loaded" };
    } catch (error) {
      return { error: toError(error), status: "failed" };
    }
  }

  private reconcileAttachment(
    libraryID: number,
    attachmentKey: string,
    generation: number,
    loaded: LoadedFormulaReviewAttachment["entries"],
  ): void {
    const incomingIDs = new Set(loaded.map(({ entry }) => entry.id));
    for (const { entry, source } of loaded) {
      this.applyUpdate(
        { entry, entryID: entry.id, generation, kind: "upsert" },
        source,
      );
    }
    for (const current of [...this.entries.values()]) {
      if (
        current.libraryID === libraryID &&
        current.attachmentKey === attachmentKey &&
        !incomingIDs.has(current.id)
      ) {
        this.applyUpdate({
          entryID: current.id,
          generation,
          kind: "delete",
        });
      }
    }
  }

  private applyUpdate(
    event: FormulaReviewUpdateEvent,
    source?: FormulaReviewSource,
  ): boolean {
    const current = this.entries.get(event.entryID);
    const tombstoneGeneration = this.tombstones.get(event.entryID);
    if (!shouldApplyFormulaReviewUpdate(current, tombstoneGeneration, event)) {
      if (
        isFormulaReviewEqualGenerationConflict(
          current,
          tombstoneGeneration,
          event,
        )
      ) {
        this.scheduleTargetedRefresh(event.entryID);
      }
      return false;
    }
    if (event.kind === "upsert") {
      this.entries.set(event.entryID, event.entry);
      if (source) this.sources.set(event.entryID, source);
      if (
        tombstoneGeneration !== undefined &&
        event.generation > tombstoneGeneration
      ) {
        this.tombstones.delete(event.entryID);
      }
    } else {
      this.entries.delete(event.entryID);
      this.sources.delete(event.entryID);
      this.tombstones.set(event.entryID, event.generation);
    }
    for (const listener of this.updateListeners) {
      try {
        listener(event);
      } catch (error) {
        this.platform.logError(toError(error));
      }
    }
    return true;
  }

  private scheduleTargetedRefresh(entryID: string): void {
    if (this.targetedRefreshes.has(entryID)) return;
    const match = /^(\d+):([^:]+):(.+)$/.exec(entryID);
    if (!match) {
      this.platform.logError(
        new Error(`Invalid Formula Review entry ID: ${entryID}`),
      );
      return;
    }
    this.targetedRefreshes.add(entryID);
    void this.refreshEntry(Number(match[1]), match[2], match[3])
      .catch((error) => this.platform.logError(toError(error)))
      .finally(() => this.targetedRefreshes.delete(entryID));
  }

  private createSnapshot(snapshotGeneration: number): FormulaReviewSnapshot {
    return {
      entries: [...this.entries.values()].sort(compareReviewEntries),
      loadedAt: new Date().toISOString(),
      snapshotGeneration,
      tombstones: [...this.tombstones].map(([entryID, generation]) => ({
        entryID,
        generation,
      })),
    };
  }

  private nextGeneration(): number {
    if (this.sourceGeneration >= Number.MAX_SAFE_INTEGER) {
      throw new Error("Formula review source generation is exhausted");
    }
    return ++this.sourceGeneration;
  }

  private async requireCurrentCase(
    source: FormulaReviewSource,
    request: {
      expectedImageIdentity: string;
      expectedRevision: number;
    },
  ): Promise<FormulaCase> {
    const formulaCase = await this.resultStore.readFormulaCase(
      source.attachment,
      source.result.id,
    );
    if (!formulaCase) throw new Error("Formula case no longer exists");
    if (formulaCase.imageIdentity !== request.expectedImageIdentity) {
      throw new Error("Formula image changed during review");
    }
    if (formulaCase.revision !== request.expectedRevision) {
      throw new Error("Formula case changed during review");
    }
    return formulaCase;
  }

  private async refreshCommittedEntry(
    entryID: string,
    source: FormulaReviewSource,
  ): Promise<FormulaReviewQueueEntry> {
    const mutationKey = getAttachmentMutationKey(
      source.attachment.libraryID,
      source.attachment.key,
    );
    const mutation = this.ownedMutations.get(mutationKey);
    const observedCommitSequence = mutation?.commitSequence ?? 0;
    const refreshed = await this.refreshEntry(
      source.attachment.libraryID,
      source.attachment.key,
      source.result.id,
    );
    if (mutation && this.ownedMutations.get(mutationKey) === mutation) {
      mutation.observedCommitSequence = Math.max(
        mutation.observedCommitSequence,
        observedCommitSequence,
      );
    }
    if (!refreshed || refreshed.id !== entryID) {
      throw new Error("Formula result no longer exists");
    }
    return refreshed;
  }

  private async withOwnedMutation<Result>(
    source: FormulaReviewSource,
    operation: () => Promise<Result>,
  ): Promise<Result> {
    const libraryID = source.attachment.libraryID;
    const attachmentKey = source.attachment.key;
    const key = getAttachmentMutationKey(libraryID, attachmentKey);
    let state = this.ownedMutations.get(key);
    if (!state) {
      state = { commitSequence: 0, depth: 0, observedCommitSequence: 0 };
      this.ownedMutations.set(key, state);
    }
    state.depth++;
    try {
      return await operation();
    } finally {
      state.depth--;
      if (state.depth === 0 && this.ownedMutations.get(key) === state) {
        this.ownedMutations.delete(key);
        if (state.commitSequence > state.observedCommitSequence) {
          this.scheduleAttachmentRefresh(libraryID, attachmentKey);
        }
      }
    }
  }

  private scheduleAttachmentRefresh(
    libraryID: number,
    attachmentKey: string,
  ): void {
    void this.refreshAttachment(libraryID, attachmentKey).catch((error) =>
      this.platform.logError(toError(error)),
    );
  }

  private createEntry(
    entryID: string,
    source: FormulaReviewSource,
    sourceGeneration: number,
  ): FormulaReviewQueueEntry {
    const { attachment, formulaCase, libraryName, result } = source;
    if (!isFormulaReviewQueueStatus(formulaCase.status)) {
      throw new Error("Formula case is not visible in the review queue");
    }
    const runs = new Map(formulaCase.runs.map((run) => [run.id, run]));
    const candidates: FormulaReviewCandidateView[] = formulaCase.candidates.map(
      (candidate) => {
        const run = candidate.runId ? runs.get(candidate.runId) : undefined;
        return {
          createdAt: candidate.createdAt,
          id: candidate.id,
          latex: candidate.latex,
          source: candidate.source,
          ...(run?.adapterId ? { adapterId: run.adapterId } : {}),
          ...(run?.model ? { model: run.model } : {}),
          ...(candidate.supersedesCandidateId
            ? { supersedesCandidateID: candidate.supersedesCandidateId }
            : {}),
        };
      },
    );
    const reviews = formulaCase.reviews.map((review) => {
      const run = review.runId ? runs.get(review.runId) : undefined;
      return {
        candidateID: review.candidateId,
        createdAt: review.createdAt,
        decision: review.decision,
        id: review.id,
        kind: review.kind,
        ...(run?.adapterId ? { adapterId: run.adapterId } : {}),
        ...(run?.model ? { model: run.model } : {}),
        ...(review.reason ? { reason: review.reason } : {}),
        ...(review.revisionCandidateId
          ? { revisionCandidateID: review.revisionCandidateId }
          : {}),
      };
    });
    const documentItem = attachment.topLevelItem ?? attachment;
    const attachmentTitle =
      resolveAttachmentTitle(attachment) ||
      documentItem.getDisplayTitle().trim();
    const documentTitle =
      documentItem.getDisplayTitle().trim() || attachmentTitle;
    const documentCreators = getDocumentCreatorNames(documentItem);
    const documentYear = getDocumentYear(documentItem);
    const paperReference = normalizeFormulaPaperReference(
      result.detectedComment ?? result.comment,
    );
    return {
      attachmentKey: attachment.key,
      attachmentTitle,
      candidates,
      comment: result.comment,
      ...(documentCreators.length ? { documentCreators } : {}),
      documentItemKey: documentItem.key || attachment.key,
      documentTitle,
      ...(documentYear ? { documentYear } : {}),
      id: entryID,
      imageIdentity: formulaCase.imageIdentity,
      libraryID: attachment.libraryID,
      libraryName,
      pageIndex: result.pageIndex,
      pageLabel: result.pageLabel || String(result.pageIndex + 1),
      ...(paperReference ? { paperReference } : {}),
      rect: [...result.rect] as Rect,
      resultID: result.id,
      revision: formulaCase.revision,
      reviews,
      ...(formulaCase.selectedCandidateId
        ? { selectedCandidateID: formulaCase.selectedCandidateId }
        : {}),
      sourceGeneration,
      status: formulaCase.status,
      updatedAt: formulaCase.updatedAt,
    };
  }

  private requireSource(entryID: string): FormulaReviewSource {
    const source = this.sources.get(entryID);
    if (!source) {
      throw new Error("Formula review entry is unavailable; refresh the queue");
    }
    return source;
  }

  private requireProviderWorkflow(): ReviewProviderWorkflow {
    if (!this.providerWorkflow) {
      throw new Error("Formula provider workflow is unavailable");
    }
    return this.providerWorkflow;
  }
}

function getAttachmentMutationKey(
  libraryID: number,
  attachmentKey: string,
): string {
  return `${libraryID}:${attachmentKey}`;
}

function getDocumentCreatorNames(item: Zotero.Item): string[] {
  const creators = item.getCreators?.() ?? [];
  return creators.flatMap(({ firstName, lastName }) => {
    const name = `${firstName} ${lastName}`.trim();
    return name ? [name] : [];
  });
}

function getDocumentYear(item: Zotero.Item): string {
  const date = item.getField?.("date", true) ?? "";
  return date.match(/(?:^|\D)((?:1[5-9]|20|21)\d{2})(?=\D|$)/)?.[1] ?? "";
}

function compareReviewEntries(
  first: FormulaReviewQueueEntry,
  second: FormulaReviewQueueEntry,
): number {
  return (
    first.documentTitle.localeCompare(second.documentTitle) ||
    first.libraryID - second.libraryID ||
    first.documentItemKey.localeCompare(second.documentItemKey) ||
    first.attachmentTitle.localeCompare(second.attachmentTitle) ||
    first.attachmentKey.localeCompare(second.attachmentKey) ||
    first.pageIndex - second.pageIndex ||
    first.rect[1] - second.rect[1] ||
    first.rect[0] - second.rect[0] ||
    first.resultID.localeCompare(second.resultID)
  );
}

async function mapConcurrent<Input, Output>(
  inputs: readonly Input[],
  concurrency: number,
  task: (input: Input) => Promise<Output>,
): Promise<Output[]> {
  const outputs = new Array<Output>(inputs.length);
  let nextIndex = 0;
  const workers = Array.from(
    { length: Math.min(concurrency, inputs.length) },
    async () => {
      while (nextIndex < inputs.length) {
        const index = nextIndex++;
        outputs[index] = await task(inputs[index]);
      }
    },
  );
  await Promise.all(workers);
  return outputs;
}

function toError(value: unknown): Error {
  return value instanceof Error ? value : new Error(String(value));
}
