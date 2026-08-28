import {
  isFormulaReviewQueueStatus,
  normalizeFormulaPaperReference,
  type FormulaReviewCandidateView,
  type FormulaReviewImage,
  type FormulaReviewQueueEntry,
  type FormulaReviewSnapshot,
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
  FormulaRecognitionInput,
  StoredFigureResult,
  StoredFormulaCandidateAppendResult,
  StoredFormulaCaseResult,
  StoredFormulaDecisionResult,
} from "../results/figureResultStore";
import { FigureResultStore } from "../results/figureResultStore";
import type {
  FormulaProviderWorkflow,
  ProviderRecognitionResult,
} from "./formulaProviderWorkflow";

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

export class FormulaReviewIndex {
  private readonly externalRefreshGenerations = new Map<string, number>();
  private readonly focusListeners = new Set<(entryID: string) => void>();
  private requestedEntryID?: string;
  private sources = new Map<string, FormulaReviewSource>();
  private readonly updateListeners = new Set<
    (entry: FormulaReviewQueueEntry) => void
  >();

  constructor(
    private readonly resultStore: FormulaReviewStore = new FigureResultStore(),
    private readonly platform: FormulaReviewPlatform = createZoteroFormulaReviewPlatform(),
    private readonly providerWorkflow?: ReviewProviderWorkflow,
  ) {}

  public async loadQueue(): Promise<FormulaReviewSnapshot> {
    const libraries = this.platform
      .listLibraries()
      .sort((first, second) => first.name.localeCompare(second.name));
    const nextSources = new Map<string, FormulaReviewSource>();
    const entries: FormulaReviewQueueEntry[] = [];
    for (const library of libraries) {
      const attachmentKeys = await this.resultStore.listIndexedAttachmentKeys(
        library.id,
      );
      const batches = await mapConcurrent(
        attachmentKeys,
        ATTACHMENT_LOAD_CONCURRENCY,
        (attachmentKey) =>
          this.loadAttachment(
            library.id,
            library.name,
            attachmentKey,
            nextSources,
          ),
      );
      entries.push(...batches.flat());
    }
    entries.sort(compareReviewEntries);
    this.sources = nextSources;
    return { entries, loadedAt: new Date().toISOString() };
  }

  public async refreshEntry(
    libraryID: number,
    attachmentKey: string,
    resultID: string,
  ): Promise<FormulaReviewQueueEntry | undefined> {
    const entryID = `${libraryID}:${attachmentKey}:${resultID}`;
    const generation = (this.externalRefreshGenerations.get(entryID) ?? 0) + 1;
    this.externalRefreshGenerations.set(entryID, generation);
    const libraryName =
      this.platform.listLibraries().find(({ id }) => id === libraryID)?.name ??
      String(libraryID);
    const refreshedSources = new Map<string, FormulaReviewSource>();
    const entries = await this.loadAttachment(
      libraryID,
      libraryName,
      attachmentKey,
      refreshedSources,
    );
    if (this.externalRefreshGenerations.get(entryID) !== generation) {
      return undefined;
    }
    const entry = entries.find(({ id }) => id === entryID);
    const source = refreshedSources.get(entryID);
    if (!entry || !source) return undefined;
    this.sources.set(entryID, source);
    for (const listener of this.updateListeners) listener(entry);
    return entry;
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
    let result = source.result;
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
      result = appended.result;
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
    return this.commitDecision(request.entryID, source, decision, result);
  }

  public async saveDraft(
    request: SaveFormulaReviewDraftRequest,
  ): Promise<FormulaReviewQueueEntry> {
    const source = this.requireSource(request.entryID);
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
      return this.createEntry(request.entryID, current);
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
    return this.commitDecision(
      request.entryID,
      source,
      appended,
      appended.result,
    );
  }

  public async reject(
    request: RejectFormulaReviewRequest,
  ): Promise<FormulaReviewQueueEntry> {
    const source = this.requireSource(request.entryID);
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
    return this.commitDecision(
      request.entryID,
      source,
      decision,
      decision.result,
    );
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
    const workflow = this.requireProviderWorkflow();
    const source = this.requireSource(request.entryID);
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
    const recognized = await workflow.recognize(
      source.attachment,
      source.result.id,
      {
        ...(source.formulaCase.status === "unrecognized"
          ? {}
          : { expectedRevision: request.expectedRevision }),
        ...(request.profileID ? { profileID: request.profileID } : {}),
      },
    );
    return this.commitProviderResult(request.entryID, source, recognized);
  }

  public async requestModelReview(
    request: RequestFormulaModelReview,
  ): Promise<FormulaReviewQueueEntry> {
    const workflow = this.requireProviderWorkflow();
    const source = this.requireSource(request.entryID);
    await this.requireCurrentCase(source, request);
    const reviewed = await workflow.review(source.attachment, {
      candidateID: request.candidateID,
      expectedImageIdentity: request.expectedImageIdentity,
      expectedRevision: request.expectedRevision,
      ...(request.profileID ? { profileID: request.profileID } : {}),
      resultID: source.result.id,
    });
    return this.commitProviderResult(request.entryID, source, reviewed);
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
    listener: (entry: FormulaReviewQueueEntry) => void,
  ): () => void {
    this.updateListeners.add(listener);
    return () => this.updateListeners.delete(listener);
  }

  private async loadAttachment(
    libraryID: number,
    libraryName: string,
    attachmentKey: string,
    sources: Map<string, FormulaReviewSource>,
  ): Promise<FormulaReviewQueueEntry[]> {
    try {
      const attachment = await this.platform.getAttachment(
        libraryID,
        attachmentKey,
      );
      if (!attachment || !attachment.isPDFAttachment()) return [];
      const records = await this.resultStore.listFormulaCases(attachment);
      const entries: FormulaReviewQueueEntry[] = [];
      for (const { formulaCase, result } of records) {
        if (!isFormulaReviewQueueStatus(formulaCase.status)) {
          continue;
        }
        const entryID = `${libraryID}:${attachment.key}:${result.id}`;
        const source = { attachment, formulaCase, libraryName, result };
        sources.set(entryID, source);
        entries.push(this.createEntry(entryID, source));
      }
      return entries;
    } catch (error) {
      this.platform.logError(toError(error));
      return [];
    }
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

  private commitDecision(
    entryID: string,
    previous: FormulaReviewSource,
    decision: StoredFormulaDecisionResult,
    fallbackResult: StoredFigureResult,
  ): FormulaReviewQueueEntry {
    const source: FormulaReviewSource = {
      ...previous,
      formulaCase: decision.formulaCase,
      result: decision.result ?? fallbackResult,
    };
    this.sources.set(entryID, source);
    const entry = this.createEntry(entryID, source);
    for (const listener of this.updateListeners) listener(entry);
    return entry;
  }

  private commitProviderResult(
    entryID: string,
    previous: FormulaReviewSource,
    result: StoredFormulaDecisionResult | ProviderRecognitionResult,
  ): FormulaReviewQueueEntry {
    return this.commitDecision(entryID, previous, result, result.result);
  }

  private createEntry(
    entryID: string,
    source: FormulaReviewSource,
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
