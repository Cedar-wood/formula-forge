import type {
  FormulaLatexState,
  FormulaRecognitionInput,
  StoredFigureResult,
  StoredFormulaDecisionResult,
} from "../results/figureResultStore";
import type { FormulaLatexPlatform } from "../../platform/zotero/formulaLatex";
import { createZoteroFormulaLatexPlatform } from "../../platform/zotero/formulaLatex";
import { AsyncPermitPool } from "../concurrency/asyncPermitPool";
import {
  isCancellationError,
  OperationCancelledError,
  throwIfAborted,
} from "../../utils/cancellation";
import {
  FormulaLatexServiceError,
  recognizeFormulaLatex,
} from "./formulaLatexService";
import type {
  FormulaProviderWorkflow,
  ProviderReviewRequest,
} from "./formulaProviderWorkflow";
import type { FormulaCase } from "../../domain/formulaCases";
import type { FormulaBatchTarget } from "../../domain/formulaBatch";
import {
  FormulaProviderError,
  getFormulaProviderErrorMessage,
  isFormulaProviderErrorCode,
  type FormulaProviderErrorCode,
} from "./providers/errors";
import { FORMULA_PROMPT_VERSION } from "./providers";

const FORMULA_REQUEST_CONCURRENCY = 2;
const MAX_AUTOMATIC_ATTEMPTS = 10_000;

export interface FormulaLatexUpdate {
  attachmentKey: string;
  libraryID: number;
  result: StoredFigureResult;
}

type FormulaLatexListener = (update: FormulaLatexUpdate) => void;

interface ActiveFormulaRequest<Result> {
  controller: AbortController;
  promise: Promise<Result>;
  settled: boolean;
  waiters: number;
}

interface FormulaLatexResultStore {
  appendFormulaCandidate?(
    item: Zotero.Item,
    resultID: string,
    input: {
      expectedImageIdentity: string;
      expectedRevision?: number;
      latex: string;
      source: "recognition";
    },
  ): Promise<{ result: StoredFigureResult } | undefined>;
  list(item: Zotero.Item): Promise<StoredFigureResult[]>;
  listIndexedAttachmentKeys(libraryID: number): Promise<string[]>;
  readFormulaRecognitionInput(
    item: Zotero.Item,
    resultID: string,
    signal?: AbortSignal,
  ): Promise<FormulaRecognitionInput | undefined>;
  readFormulaLatexState(
    item: Zotero.Item,
    resultID: string,
  ): Promise<FormulaLatexState | undefined>;
  readFormulaCase?(
    item: Zotero.Item,
    resultID: string,
  ): Promise<FormulaCase | undefined>;
  updateFormulaLatex(
    item: Zotero.Item,
    resultID: string,
    latex: string,
    expectedImageIdentity?: string,
    expectedLatex?: string | null,
  ): Promise<StoredFigureResult | undefined>;
}

export interface FormulaLatexBatchProgress {
  completed: number;
  failed: number;
  phase: "recognizing" | "scanning";
  /** First item failure, normalized so it is safe to show in the UI. */
  representativeFailure?: FormulaLatexBatchFailure;
  succeeded: number;
  total: number;
}

export type FormulaLatexBatchFailureCode =
  | FormulaProviderErrorCode
  | "recognition-failed";

export interface FormulaLatexBatchFailure {
  code: FormulaLatexBatchFailureCode;
  message: string;
}

export interface FormulaLatexBatchSummary {
  failed: number;
  /** First item failure, normalized so it is safe to show in the UI. */
  representativeFailure?: FormulaLatexBatchFailure;
  succeeded: number;
  total: number;
}

export interface FormulaLatexBatchDisclosure {
  total: number;
}

export interface FormulaLatexSelectedBatchOptions {
  confirmRequests?: (
    disclosure: FormulaLatexBatchDisclosure,
  ) => boolean | Promise<boolean>;
  onProgress?: (progress: FormulaLatexBatchProgress) => void;
  profileID?: string;
  signal?: AbortSignal;
}

export interface FormulaLatexCoordinatorOptions {
  getApiKey?(): string;
  isAutoRecognitionEnabled?(): boolean;
  platform?: FormulaLatexPlatform;
  providerWorkflow?: Pick<FormulaProviderWorkflow, "recognizeInput"> &
    Partial<
      Pick<
        FormulaProviderWorkflow,
        "getRecognitionRequestIdentity" | "getReviewRequestIdentity" | "review"
      >
    >;
  recognize?: typeof recognizeFormulaLatex;
  resolveRecognitionProfileID?(requested?: string): string | undefined;
}

export interface FormulaLatexRecognitionOptions {
  /** Internal auto-recognition path; retries require an explicit user action. */
  automatic?: boolean;
  force?: boolean;
  /** Separates an explicitly independent re-recognition operation. */
  operationNonce?: string;
  profileID?: string;
  signal?: AbortSignal;
}

export interface FormulaLatexEditSnapshot extends FormulaLatexState {
  latex: string;
}

export class FormulaLatexCoordinator {
  private readonly active = new Map<
    string,
    ActiveFormulaRequest<StoredFigureResult>
  >();
  private readonly activeReviews = new Map<
    string,
    ActiveFormulaRequest<StoredFormulaDecisionResult>
  >();
  private readonly automaticAttempts = new Set<string>();
  private readonly getApiKey: () => string;
  private readonly isAutoEnabled: () => boolean;
  private readonly listeners = new Set<FormulaLatexListener>();
  private readonly lifecycleController = new AbortController();
  private readonly permits = new AsyncPermitPool(FORMULA_REQUEST_CONCURRENCY);
  private readonly platform: FormulaLatexPlatform;
  private readonly providerWorkflow?: Pick<
    FormulaProviderWorkflow,
    "recognizeInput"
  > &
    Partial<
      Pick<
        FormulaProviderWorkflow,
        "getRecognitionRequestIdentity" | "getReviewRequestIdentity" | "review"
      >
    >;
  private readonly recognizer: typeof recognizeFormulaLatex;
  private readonly resolveRecognitionProfileID: (
    requested?: string,
  ) => string | undefined;

  constructor(
    private readonly resultStore: FormulaLatexResultStore,
    options: FormulaLatexCoordinatorOptions = {},
  ) {
    this.platform = options.platform ?? createZoteroFormulaLatexPlatform();
    this.providerWorkflow = options.providerWorkflow;
    this.recognizer = options.recognize ?? recognizeFormulaLatex;
    this.resolveRecognitionProfileID =
      options.resolveRecognitionProfileID ?? ((requested) => requested);
    // Production code supplies ProviderWorkflow and its credential store.
    // The legacy recognizer remains injectable for focused compatibility
    // tests, but it must never fall back to a plaintext preference.
    this.getApiKey = options.getApiKey ?? (() => "");
    this.isAutoEnabled = options.isAutoRecognitionEnabled ?? (() => false);
  }

  public subscribe(listener: FormulaLatexListener): () => void {
    throwIfAborted(this.lifecycleController.signal);
    this.listeners.add(listener);
    return () => this.listeners.delete(listener);
  }

  public dispose(): void {
    if (this.lifecycleController.signal.aborted) return;
    this.lifecycleController.abort();
    this.listeners.clear();
    this.automaticAttempts.clear();
  }

  public recognizeAttachment(item: Zotero.Item): void {
    if (this.lifecycleController.signal.aborted) return;
    void this.resultStore
      .list(item)
      .then((results) => {
        if (this.lifecycleController.signal.aborted) return;
        for (const result of results) {
          if (result.kind !== "formula") continue;
          if (!result.latex && this.isAutoEnabled()) {
            void this.recognize(item, result, { automatic: true }).catch(
              (error) => {
                if (!isCancellationError(error)) {
                  this.platform.logError(toError(error));
                }
              },
            );
          }
        }
      })
      .catch((error) => {
        if (!isCancellationError(error)) this.platform.logError(toError(error));
      });
  }

  public async recognizeStoredFormulae(
    onProgress: (progress: FormulaLatexBatchProgress) => void = () => {},
    signal?: AbortSignal,
    confirmRequests?: (
      disclosure: FormulaLatexBatchDisclosure,
    ) => boolean | Promise<boolean>,
  ): Promise<FormulaLatexBatchSummary> {
    throwIfAborted(signal);
    throwIfAborted(this.lifecycleController.signal);
    this.reportBatchProgress(onProgress, {
      completed: 0,
      failed: 0,
      phase: "scanning",
      succeeded: 0,
      total: 0,
    });
    const targets = await this.listStoredFormulaeWithoutLatex(signal);
    throwIfAborted(signal);
    throwIfAborted(this.lifecycleController.signal);
    return this.recognizeResolvedBatch(targets, {
      confirmRequests,
      onProgress,
      signal,
    });
  }

  public async recognizeStoredFormulaTargets(
    requested: readonly FormulaBatchTarget[],
    options: FormulaLatexSelectedBatchOptions = {},
  ): Promise<FormulaLatexBatchSummary> {
    const { onProgress = () => {}, signal } = options;
    throwIfAborted(signal);
    throwIfAborted(this.lifecycleController.signal);
    this.reportBatchProgress(onProgress, {
      completed: 0,
      failed: 0,
      phase: "scanning",
      succeeded: 0,
      total: 0,
    });
    const targets = await this.resolveStoredFormulaTargets(requested, signal);
    return this.recognizeResolvedBatch(targets, options);
  }

  public async recognize(
    item: Zotero.Item,
    result: StoredFigureResult,
    options: FormulaLatexRecognitionOptions = {},
  ): Promise<StoredFigureResult> {
    throwIfAborted(options.signal);
    throwIfAborted(this.lifecycleController.signal);
    if (result.kind !== "formula") {
      throw new Error("LaTeX recognition requires a formula result");
    }
    if (options.force && !options.operationNonce?.trim()) {
      throw new Error("Forced formula recognition requires an operation nonce");
    }
    const state = await this.resultStore.readFormulaRecognitionInput(
      item,
      result.id,
      options.signal,
    );
    throwIfAborted(options.signal);
    throwIfAborted(this.lifecycleController.signal);
    if (!state) throw new Error("Formula result no longer exists");
    if (state.latex && !options.force) return state.result;
    const profileID = this.resolveRecognitionProfileID(options.profileID);
    const providerIdentity =
      this.providerWorkflow?.getRecognitionRequestIdentity?.(profileID) ??
      JSON.stringify([profileID ?? null, "legacy", FORMULA_PROMPT_VERSION]);
    if (options.automatic) {
      const automaticKey = createAutomaticRecognitionFingerprint(
        item,
        result.id,
        state.imageIdentity,
        providerIdentity,
      );
      if (this.automaticAttempts.has(automaticKey)) return state.result;
      this.rememberAutomaticAttempt(automaticKey);
    }
    const requestKey = createRecognitionFingerprint(item, result.id, state, {
      force: options.force === true,
      operationNonce: options.operationNonce,
      providerIdentity,
    });
    let active = this.active.get(requestKey);
    if (active?.controller.signal.aborted) {
      if (this.active.get(requestKey) === active) {
        this.active.delete(requestKey);
      }
      active = undefined;
    }
    if (!active) {
      active = this.startRecognition(
        item,
        state.result,
        requestKey,
        options.force === true,
        profileID,
      );
    }
    return this.waitForRecognition(active, options.signal);
  }

  /**
   * Coalesces model reviews across every open Gallery/Review window. The key is
   * deliberately semantic and secret-free: requests only join when the image,
   * case revision, candidate text, provider profile/model and prompt match.
   */
  public async review(
    item: Zotero.Item,
    request: ProviderReviewRequest,
  ): Promise<StoredFormulaDecisionResult> {
    throwIfAborted(request.signal);
    throwIfAborted(this.lifecycleController.signal);
    const review = this.providerWorkflow?.review;
    if (!review) throw new Error("Formula model review is unavailable");
    const formulaCase = await this.resultStore.readFormulaCase?.(
      item,
      request.resultID,
    );
    throwIfAborted(request.signal);
    throwIfAborted(this.lifecycleController.signal);
    if (!formulaCase) throw new Error("Formula case no longer exists");
    if (formulaCase.imageIdentity !== request.expectedImageIdentity) {
      throw new Error("Formula image changed before model review");
    }
    if (formulaCase.revision !== request.expectedRevision) {
      throw new Error("Formula case changed before model review");
    }
    const candidate = formulaCase.candidates.find(
      ({ id }) => id === request.candidateID,
    );
    if (!candidate) throw new Error("Formula review candidate is unavailable");
    const profileID = this.resolveRecognitionProfileID(request.profileID);
    const providerIdentity =
      this.providerWorkflow?.getReviewRequestIdentity?.(profileID) ??
      JSON.stringify([
        profileID ?? null,
        "legacy-review",
        FORMULA_PROMPT_VERSION,
      ]);
    const requestKey = createReviewFingerprint(item, request, {
      candidateLatex: candidate.latex,
      providerIdentity,
    });
    let active = this.activeReviews.get(requestKey);
    if (active?.controller.signal.aborted) {
      if (this.activeReviews.get(requestKey) === active) {
        this.activeReviews.delete(requestKey);
      }
      active = undefined;
    }
    if (!active) {
      active = this.startReview(item, request, requestKey, profileID);
    }
    return this.waitForRequest(active, request.signal);
  }

  public async update(
    item: Zotero.Item,
    resultID: string,
    latex: string,
    expected?: FormulaLatexEditSnapshot,
  ): Promise<StoredFigureResult | undefined> {
    throwIfAborted(this.lifecycleController.signal);
    const updated = await this.resultStore.updateFormulaLatex(
      item,
      resultID,
      latex,
      expected?.imageIdentity,
      expected?.latex,
    );
    if (updated) this.notify(item, updated);
    return updated;
  }

  public async prepareEdit(
    item: Zotero.Item,
    resultID: string,
  ): Promise<FormulaLatexEditSnapshot | undefined> {
    throwIfAborted(this.lifecycleController.signal);
    const state = await this.resultStore.readFormulaLatexState(item, resultID);
    throwIfAborted(this.lifecycleController.signal);
    return state?.latex ? { ...state, latex: state.latex } : undefined;
  }

  public publish(item: Zotero.Item, result: StoredFigureResult): void {
    this.notify(item, result);
  }

  private startRecognition(
    item: Zotero.Item,
    result: StoredFigureResult,
    requestKey: string,
    force: boolean,
    profileID?: string,
  ): ActiveFormulaRequest<StoredFigureResult> {
    const controller = new AbortController();
    const abort = () => controller.abort();
    this.lifecycleController.signal.addEventListener("abort", abort, {
      once: true,
    });
    if (this.lifecycleController.signal.aborted) controller.abort();
    const operation = this.runRecognition(
      item,
      result,
      force,
      result.latex ?? null,
      controller.signal,
      profileID,
    );
    const promise = operation.finally(() => {
      this.lifecycleController.signal.removeEventListener("abort", abort);
    });
    const active: ActiveFormulaRequest<StoredFigureResult> = {
      controller,
      promise,
      settled: false,
      waiters: 0,
    };
    this.active.set(requestKey, active);
    const finish = () => {
      active.settled = true;
      if (this.active.get(requestKey) === active)
        this.active.delete(requestKey);
    };
    void promise.then(finish, finish);
    return active;
  }

  private startReview(
    item: Zotero.Item,
    request: ProviderReviewRequest,
    requestKey: string,
    profileID?: string,
  ): ActiveFormulaRequest<StoredFormulaDecisionResult> {
    const controller = new AbortController();
    const abort = () => controller.abort();
    this.lifecycleController.signal.addEventListener("abort", abort, {
      once: true,
    });
    if (this.lifecycleController.signal.aborted) controller.abort();
    const operation = this.runReview(
      item,
      request,
      profileID,
      controller.signal,
    );
    const promise = operation.finally(() => {
      this.lifecycleController.signal.removeEventListener("abort", abort);
    });
    const active: ActiveFormulaRequest<StoredFormulaDecisionResult> = {
      controller,
      promise,
      settled: false,
      waiters: 0,
    };
    this.activeReviews.set(requestKey, active);
    const finish = () => {
      active.settled = true;
      if (this.activeReviews.get(requestKey) === active) {
        this.activeReviews.delete(requestKey);
      }
    };
    void promise.then(finish, finish);
    return active;
  }

  private rememberAutomaticAttempt(key: string): void {
    this.automaticAttempts.add(key);
    while (this.automaticAttempts.size > MAX_AUTOMATIC_ATTEMPTS) {
      const oldest = this.automaticAttempts.values().next().value as
        | string
        | undefined;
      if (oldest === undefined) break;
      this.automaticAttempts.delete(oldest);
    }
  }

  private async runRecognition(
    item: Zotero.Item,
    result: StoredFigureResult,
    force: boolean,
    expectedLatex: string | null,
    signal: AbortSignal,
    profileID?: string,
  ): Promise<StoredFigureResult> {
    let release: (() => void) | undefined;
    try {
      release = await this.permits.acquire(signal);
      const input = await this.resultStore.readFormulaRecognitionInput(
        item,
        result.id,
        signal,
      );
      if (!input) throw new Error("Formula result no longer exists");
      if (input.latex && !force) return input.result;
      if (force && input.latex !== expectedLatex) {
        throw new Error("Formula LaTeX changed during recognition");
      }
      throwIfAborted(signal);
      const updated = this.providerWorkflow
        ? (
            await this.providerWorkflow.recognizeInput(item, result.id, input, {
              ...(profileID ? { profileID } : {}),
              signal,
            })
          ).result
        : await this.runLegacyRecognition(
            item,
            result.id,
            input,
            expectedLatex,
            signal,
          );
      if (!updated) throw new Error("Formula result no longer exists");
      this.notify(item, updated);
      return updated;
    } catch (error) {
      if (signal.aborted || isCancellationError(error)) {
        throw new OperationCancelledError();
      }
      throw error;
    } finally {
      release?.();
    }
  }

  private async runReview(
    item: Zotero.Item,
    request: ProviderReviewRequest,
    profileID: string | undefined,
    signal: AbortSignal,
  ): Promise<StoredFormulaDecisionResult> {
    let release: (() => void) | undefined;
    try {
      release = await this.permits.acquire(signal);
      const review = this.providerWorkflow?.review;
      if (!review) throw new Error("Formula model review is unavailable");
      const saved = await review.call(this.providerWorkflow, item, {
        ...request,
        ...(profileID ? { profileID } : {}),
        signal,
      });
      throwIfAborted(signal);
      this.notify(item, saved.result);
      return saved;
    } catch (error) {
      if (signal.aborted || isCancellationError(error)) {
        throw new OperationCancelledError();
      }
      throw error;
    } finally {
      release?.();
    }
  }

  private async runLegacyRecognition(
    item: Zotero.Item,
    resultID: string,
    input: FormulaRecognitionInput,
    expectedLatex: string | null,
    signal: AbortSignal,
  ): Promise<StoredFigureResult | undefined> {
    const latex = await this.recognizer(input.image, this.getApiKey(), {
      signal,
    });
    throwIfAborted(signal);
    return this.resultStore.appendFormulaCandidate
      ? (
          await this.resultStore.appendFormulaCandidate(item, resultID, {
            expectedImageIdentity: input.imageIdentity,
            expectedRevision: input.caseRevision,
            latex,
            source: "recognition",
          })
        )?.result
      : this.resultStore.updateFormulaLatex(
          item,
          resultID,
          latex,
          input.imageIdentity,
          expectedLatex,
        );
  }

  private waitForRecognition(
    active: ActiveFormulaRequest<StoredFigureResult>,
    signal?: AbortSignal,
  ): Promise<StoredFigureResult> {
    return this.waitForRequest(active, signal);
  }

  private waitForRequest<Result>(
    active: ActiveFormulaRequest<Result>,
    signal?: AbortSignal,
  ): Promise<Result> {
    throwIfAborted(signal);
    active.waiters++;
    return new Promise<Result>((resolve, reject) => {
      let waiting = true;
      const finish = (): boolean => {
        if (!waiting) return false;
        waiting = false;
        signal?.removeEventListener("abort", abort);
        active.waiters--;
        return true;
      };
      const abort = () => {
        if (!finish()) return;
        reject(new OperationCancelledError());
        if (!active.settled && active.waiters === 0) active.controller.abort();
      };
      signal?.addEventListener("abort", abort, { once: true });
      if (signal?.aborted) abort();
      active.promise.then(
        (updated) => {
          if (finish()) resolve(updated);
        },
        (error) => {
          if (finish()) reject(error);
        },
      );
    });
  }

  private async listStoredFormulaeWithoutLatex(
    signal?: AbortSignal,
  ): Promise<Array<{ item: Zotero.Item; result: StoredFigureResult }>> {
    const targets: Array<{ item: Zotero.Item; result: StoredFigureResult }> =
      [];
    for (const { id: libraryID } of this.platform.listLibraries()) {
      throwIfAborted(signal);
      throwIfAborted(this.lifecycleController.signal);
      let keys: string[];
      try {
        keys = await this.resultStore.listIndexedAttachmentKeys(libraryID);
        throwIfAborted(signal);
        throwIfAborted(this.lifecycleController.signal);
      } catch (error) {
        if (
          signal?.aborted ||
          this.lifecycleController.signal.aborted ||
          isCancellationError(error)
        ) {
          throw new OperationCancelledError();
        }
        this.platform.logError(toError(error));
        continue;
      }
      for (const key of keys) {
        throwIfAborted(signal);
        throwIfAborted(this.lifecycleController.signal);
        try {
          const item = await this.platform.getAttachment(libraryID, key);
          throwIfAborted(signal);
          throwIfAborted(this.lifecycleController.signal);
          if (!item || !item.isPDFAttachment()) continue;
          const results = await this.resultStore.list(item);
          throwIfAborted(signal);
          throwIfAborted(this.lifecycleController.signal);
          for (const result of results) {
            if (result.kind === "formula" && !result.latex) {
              targets.push({ item, result });
            }
          }
        } catch (error) {
          if (
            signal?.aborted ||
            this.lifecycleController.signal.aborted ||
            isCancellationError(error)
          ) {
            throw new OperationCancelledError();
          }
          this.platform.logError(toError(error));
        }
      }
    }
    return targets;
  }

  private async resolveStoredFormulaTargets(
    requested: readonly FormulaBatchTarget[],
    signal?: AbortSignal,
  ): Promise<Array<{ item: Zotero.Item; result: StoredFigureResult }>> {
    const targets: Array<{ item: Zotero.Item; result: StoredFigureResult }> =
      [];
    const unique = new Map<string, FormulaBatchTarget>();
    for (const target of requested) {
      const key = `${target.libraryID}:${target.attachmentKey}:${target.resultID}`;
      if (!unique.has(key)) unique.set(key, target);
    }
    const attachments = new Map<
      string,
      Promise<{ item: Zotero.Item; results: StoredFigureResult[] } | undefined>
    >();
    for (const target of unique.values()) {
      throwIfAborted(signal);
      throwIfAborted(this.lifecycleController.signal);
      const attachmentKey = `${target.libraryID}:${target.attachmentKey}`;
      let pending = attachments.get(attachmentKey);
      if (!pending) {
        pending = this.loadStoredFormulaAttachment(target, signal);
        attachments.set(attachmentKey, pending);
      }
      const loaded = await pending;
      if (!loaded) continue;
      const result = loaded.results.find(({ id }) => id === target.resultID);
      if (result?.kind === "formula" && !result.latex) {
        targets.push({ item: loaded.item, result });
      }
    }
    return targets;
  }

  private async loadStoredFormulaAttachment(
    target: FormulaBatchTarget,
    signal?: AbortSignal,
  ): Promise<{ item: Zotero.Item; results: StoredFigureResult[] } | undefined> {
    try {
      const item = await this.platform.getAttachment(
        target.libraryID,
        target.attachmentKey,
      );
      throwIfAborted(signal);
      throwIfAborted(this.lifecycleController.signal);
      if (!item || !item.isPDFAttachment()) return undefined;
      const results = await this.resultStore.list(item);
      throwIfAborted(signal);
      throwIfAborted(this.lifecycleController.signal);
      return { item, results };
    } catch (error) {
      if (
        signal?.aborted ||
        this.lifecycleController.signal.aborted ||
        isCancellationError(error)
      ) {
        throw new OperationCancelledError();
      }
      this.platform.logError(toError(error));
      return undefined;
    }
  }

  private async recognizeResolvedBatch(
    targets: readonly { item: Zotero.Item; result: StoredFigureResult }[],
    options: FormulaLatexSelectedBatchOptions,
  ): Promise<FormulaLatexBatchSummary> {
    const {
      confirmRequests,
      onProgress = () => {},
      profileID,
      signal,
    } = options;
    if (
      targets.length > 0 &&
      confirmRequests &&
      !(await confirmRequests({ total: targets.length }))
    ) {
      throw new OperationCancelledError();
    }
    throwIfAborted(signal);
    throwIfAborted(this.lifecycleController.signal);
    const summary: FormulaLatexBatchSummary = {
      failed: 0,
      succeeded: 0,
      total: targets.length,
    };
    this.reportBatchProgress(onProgress, {
      completed: 0,
      ...summary,
      phase: "recognizing",
    });
    let nextIndex = 0;
    const workers = Array.from(
      { length: Math.min(FORMULA_REQUEST_CONCURRENCY, targets.length) },
      async () => {
        while (nextIndex < targets.length) {
          throwIfAborted(signal);
          const target = targets[nextIndex++];
          try {
            await this.recognize(target.item, target.result, {
              ...(profileID ? { profileID } : {}),
              signal,
            });
            throwIfAborted(signal);
            summary.succeeded++;
          } catch (error) {
            if (signal?.aborted || isCancellationError(error)) {
              throw new OperationCancelledError();
            }
            summary.failed++;
            const failure = normalizeBatchFailure(error);
            if (!summary.representativeFailure) {
              summary.representativeFailure = failure;
            }
            // Per-item provider failures may originate outside our adapters.
            // Log only the same normalized message that is safe for the UI;
            // never forward an arbitrary error message that could contain a
            // credential, response body, Authorization header, or image data.
            this.platform.logError(createBatchFailureError(failure));
          }
          this.reportBatchProgress(onProgress, {
            completed: summary.succeeded + summary.failed,
            ...summary,
            phase: "recognizing",
          });
        }
      },
    );
    await Promise.all(workers);
    throwIfAborted(signal);
    throwIfAborted(this.lifecycleController.signal);
    return summary;
  }

  private reportBatchProgress(
    listener: (progress: FormulaLatexBatchProgress) => void,
    progress: FormulaLatexBatchProgress,
  ): void {
    try {
      listener(progress);
    } catch (error) {
      this.platform.logError(toError(error));
    }
  }

  private notify(item: Zotero.Item, result: StoredFigureResult): void {
    const update: FormulaLatexUpdate = {
      attachmentKey: item.key,
      libraryID: item.libraryID,
      result,
    };
    for (const listener of this.listeners) {
      try {
        listener(update);
      } catch (error) {
        this.platform.logError(toError(error));
      }
    }
  }
}

function toError(value: unknown): Error {
  return value instanceof Error ? value : new Error(String(value));
}

function normalizeBatchFailure(error: unknown): FormulaLatexBatchFailure {
  if (
    error instanceof FormulaProviderError &&
    isFormulaProviderErrorCode(error.code)
  ) {
    // Resolve the stable code through the closed message catalog instead of
    // trusting either mutable property on an externally thrown Error.
    return {
      code: error.code,
      message: getFormulaProviderErrorMessage(error.code),
    };
  }
  if (error instanceof FormulaLatexServiceError) {
    switch (error.code) {
      case "missing-key":
        return providerBatchFailure("missing-credential");
      case "invalid-response":
        return providerBatchFailure("invalid-response");
      case "timeout":
        return providerBatchFailure("timeout");
      case "network":
        return providerBatchFailure("network");
      case "http":
        return providerBatchFailure("http");
    }
  }
  return {
    code: "recognition-failed",
    message: "Formula recognition failed",
  };
}

function providerBatchFailure(
  code: FormulaProviderErrorCode,
): FormulaLatexBatchFailure {
  return {
    code,
    message: getFormulaProviderErrorMessage(code),
  };
}

function createBatchFailureError(failure: FormulaLatexBatchFailure): Error {
  const error = new Error(failure.message);
  error.name = "FormulaLatexBatchError";
  return error;
}

function createRecognitionFingerprint(
  item: Zotero.Item,
  resultID: string,
  state: FormulaLatexState,
  options: {
    force: boolean;
    operationNonce?: string;
    providerIdentity: string;
  },
): string {
  return JSON.stringify([
    "recognition",
    item.libraryID,
    item.key,
    resultID,
    state.imageIdentity,
    state.caseRevision ?? null,
    state.latex,
    options.providerIdentity,
    options.force,
    options.operationNonce?.trim() || null,
  ]);
}

function createReviewFingerprint(
  item: Zotero.Item,
  request: ProviderReviewRequest,
  options: { candidateLatex: string; providerIdentity: string },
): string {
  return JSON.stringify([
    "review",
    item.libraryID,
    item.key,
    request.resultID,
    request.expectedImageIdentity,
    request.expectedRevision,
    request.candidateID,
    options.candidateLatex,
    options.providerIdentity,
    false,
    null,
  ]);
}

function createAutomaticRecognitionFingerprint(
  item: Zotero.Item,
  resultID: string,
  imageIdentity: string,
  providerIdentity: string,
): string {
  return JSON.stringify([
    "automatic-recognition",
    item.libraryID,
    item.key,
    resultID,
    imageIdentity,
    providerIdentity,
  ]);
}
