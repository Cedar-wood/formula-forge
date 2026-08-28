import type {
  FormulaCandidate,
  FormulaCase,
  FormulaReview,
  FormulaRun,
  FormulaRunError,
} from "../../domain/formulaCases";
import { renderLatexToString } from "../../utils/renderLatex";
import {
  isCancellationError,
  OperationCancelledError,
  throwIfAborted,
} from "../../utils/cancellation";
import { AsyncPermitPool } from "../concurrency/asyncPermitPool";
import type {
  FormulaRecognitionInput,
  StoredFigureResult,
  StoredFormulaCandidateAppendResult,
  StoredFormulaDecisionResult,
} from "../results/figureResultStore";
import type { FormulaProviderConfiguration } from "./formulaProviderConfiguration";
import { FormulaProviderError } from "./providers/errors";
import type {
  ProfileValidation,
  ProviderProfile,
  RecognitionOutput,
  ReviewOutput,
} from "./providers/types";

const GLOBAL_PROVIDER_CONCURRENCY = 2;
const MAX_RETRY_AFTER_MS = 30_000;

export interface FormulaProviderWorkflowStore {
  appendFormulaCandidate(
    item: Zotero.Item,
    resultID: string,
    input: Parameters<
      import("../results/figureResultStore").FigureResultStore["appendFormulaCandidate"]
    >[2],
  ): Promise<StoredFormulaCandidateAppendResult | undefined>;
  appendFormulaReview(
    item: Zotero.Item,
    resultID: string,
    input: Parameters<
      import("../results/figureResultStore").FigureResultStore["appendFormulaReview"]
    >[2],
  ): Promise<StoredFormulaDecisionResult | undefined>;
  readFormulaCase(
    item: Zotero.Item,
    resultID: string,
  ): Promise<FormulaCase | undefined>;
  readFormulaRecognitionInput(
    item: Zotero.Item,
    resultID: string,
    signal?: AbortSignal,
  ): Promise<FormulaRecognitionInput | undefined>;
  recordFormulaRun(
    item: Zotero.Item,
    resultID: string,
    input: Parameters<
      import("../results/figureResultStore").FigureResultStore["recordFormulaRun"]
    >[2],
  ): Promise<StoredFormulaDecisionResult | undefined>;
}

export interface ProviderRecognitionResult {
  candidate: FormulaCandidate;
  formulaCase: FormulaCase;
  result: StoredFigureResult;
}

export interface ProviderReviewRequest {
  candidateID: string;
  expectedImageIdentity: string;
  expectedRevision: number;
  profileID?: string;
  resultID: string;
  signal?: AbortSignal;
}

/**
 * Coordinates provider calls with credential resolution, concurrency, retry,
 * provenance, deterministic syntax checks and revision-safe persistence.
 */
export class FormulaProviderWorkflow {
  private readonly globalPermits = new AsyncPermitPool(
    GLOBAL_PROVIDER_CONCURRENCY,
  );
  private readonly profilePermits = new Map<string, AsyncPermitPool>();

  constructor(
    private readonly resultStore: FormulaProviderWorkflowStore,
    private readonly configuration: FormulaProviderConfiguration,
  ) {}

  /**
   * Stable, secret-free semantic identity used to coalesce provider calls.
   * Editing a profile in place must not join an older in-flight request.
   */
  public getRecognitionRequestIdentity(profileID?: string): string {
    const profile = this.requireProfile(profileID, "recognition");
    return createProviderRequestIdentity(profile);
  }

  /** Stable, secret-free identity for coalescing semantically equal reviews. */
  public getReviewRequestIdentity(profileID?: string): string {
    const profile = this.requireProfile(profileID, "review");
    return createProviderRequestIdentity(profile);
  }

  public async validateProfile(
    profileID: string,
    signal?: AbortSignal,
  ): Promise<ProfileValidation> {
    const profile = this.configuration.profiles.get(profileID);
    if (!profile) throw new FormulaProviderError("invalid-profile");
    const credential = await this.requireCredential(profile);
    return this.withProviderPermits(profile, signal, () =>
      this.configuration.providers.require(profile).validateProfile({
        credential,
        profile,
        signal,
      }),
    );
  }

  public async recognize(
    item: Zotero.Item,
    resultID: string,
    options: {
      expectedRevision?: number;
      profileID?: string;
      signal?: AbortSignal;
    } = {},
  ): Promise<ProviderRecognitionResult> {
    const input = await this.resultStore.readFormulaRecognitionInput(
      item,
      resultID,
      options.signal,
    );
    if (!input) throw new Error("Formula result no longer exists");
    if (
      options.expectedRevision !== undefined &&
      input.caseRevision !== options.expectedRevision
    ) {
      throw new Error("Formula case changed before recognition");
    }
    return this.recognizeInput(item, resultID, input, options);
  }

  public async recognizeInput(
    item: Zotero.Item,
    resultID: string,
    input: FormulaRecognitionInput,
    options: { profileID?: string; signal?: AbortSignal } = {},
  ): Promise<ProviderRecognitionResult> {
    throwIfAborted(options.signal);
    const profile = this.requireProfile(options.profileID, "recognition");
    const credential = await this.requireCredential(profile);
    throwIfAborted(options.signal);
    const startedAt = new Date().toISOString();
    const runID = createRecordID("run");
    try {
      const output = await this.callWithRetry(profile, options.signal, () =>
        this.configuration.providers.require(profile).recognize({
          credential,
          image: input.image,
          imageMimeType: "image/png",
          profile,
          signal: options.signal,
        }),
      );
      // Cancellation is honored until the atomic local persistence phase.
      throwIfAborted(options.signal);
      const run = createSuccessfulRun(
        runID,
        "recognition",
        profile,
        startedAt,
        output,
      );
      const appended = await this.resultStore.appendFormulaCandidate(
        item,
        resultID,
        {
          expectedImageIdentity: input.imageIdentity,
          expectedRevision: input.caseRevision,
          latex: output.latex,
          run,
          source: "recognition",
        },
      );
      if (!appended) throw new Error("Formula result no longer exists");
      const checked = await this.appendDeterministicReview(
        item,
        resultID,
        appended,
      );
      return {
        candidate: appended.candidate,
        formulaCase: checked.formulaCase,
        result: checked.result,
      };
    } catch (error) {
      if (options.signal?.aborted || isCancellationError(error)) {
        throw new OperationCancelledError();
      }
      await this.recordFailure(
        item,
        resultID,
        input,
        createFailedRun(runID, "recognition", profile, startedAt, error),
      );
      throw error;
    }
  }

  public async review(
    item: Zotero.Item,
    request: ProviderReviewRequest,
  ): Promise<StoredFormulaDecisionResult> {
    throwIfAborted(request.signal);
    const formulaCase = await this.resultStore.readFormulaCase(
      item,
      request.resultID,
    );
    if (!formulaCase) throw new Error("Formula case no longer exists");
    assertExpectedCase(formulaCase, request);
    const candidate = formulaCase.candidates.find(
      ({ id }) => id === request.candidateID,
    );
    if (!candidate) throw new Error("Formula review candidate is unavailable");
    const input = await this.resultStore.readFormulaRecognitionInput(
      item,
      request.resultID,
      request.signal,
    );
    if (!input) throw new Error("Formula result no longer exists");
    if (input.caseRevision !== request.expectedRevision) {
      throw new Error("Formula case changed before model review");
    }

    const profile = this.requireProfile(request.profileID, "review");
    const credential = await this.requireCredential(profile);
    throwIfAborted(request.signal);
    const startedAt = new Date().toISOString();
    const runID = createRecordID("run");
    try {
      const output = await this.callWithRetry(profile, request.signal, () =>
        this.configuration.providers.require(profile).review({
          candidateLatex: candidate.latex,
          credential,
          image: input.image,
          imageMimeType: "image/png",
          profile,
          signal: request.signal,
        }),
      );
      // Finish the multi-file local decision transaction once it begins.
      throwIfAborted(request.signal);
      const run = createSuccessfulRun(
        runID,
        "review",
        profile,
        startedAt,
        output,
      );
      return this.persistModelReview(item, request, candidate, output, run);
    } catch (error) {
      if (request.signal?.aborted || isCancellationError(error)) {
        throw new OperationCancelledError();
      }
      await this.recordFailure(
        item,
        request.resultID,
        input,
        createFailedRun(runID, "review", profile, startedAt, error),
      );
      throw error;
    }
  }

  private async persistModelReview(
    item: Zotero.Item,
    request: ProviderReviewRequest,
    candidate: FormulaCandidate,
    output: ReviewOutput,
    run: FormulaRun,
  ): Promise<StoredFormulaDecisionResult> {
    let revision = request.expectedRevision;
    let revisionCandidateID: string | undefined;
    if (output.verdict === "revise" && output.revisedLatex?.trim()) {
      const appended = await this.resultStore.appendFormulaCandidate(
        item,
        request.resultID,
        {
          expectedImageIdentity: request.expectedImageIdentity,
          expectedRevision: revision,
          latex: output.revisedLatex,
          run,
          source: "model-revision",
          supersedesCandidateId: candidate.id,
        },
      );
      if (!appended) throw new Error("Formula result no longer exists");
      revision = appended.formulaCase.revision;
      revisionCandidateID = appended.candidate.id;
    }
    const review: FormulaReview = {
      candidateId: candidate.id,
      createdAt: run.completedAt,
      decision: output.verdict,
      id: createRecordID("review"),
      kind: "model",
      runId: run.id,
      ...(cleanReason(output.reason)
        ? { reason: cleanReason(output.reason) }
        : {}),
      ...(revisionCandidateID
        ? { revisionCandidateId: revisionCandidateID }
        : {}),
    };
    const saved = await this.resultStore.appendFormulaReview(
      item,
      request.resultID,
      {
        expectedImageIdentity: request.expectedImageIdentity,
        expectedRevision: revision,
        review,
        ...(revisionCandidateID ? {} : { run }),
      },
    );
    if (!saved) throw new Error("Formula result no longer exists");
    return saved;
  }

  private async appendDeterministicReview(
    item: Zotero.Item,
    resultID: string,
    appended: StoredFormulaCandidateAppendResult,
  ): Promise<StoredFormulaDecisionResult> {
    let accepted = true;
    try {
      renderLatexToString(appended.candidate.latex, { throwOnError: true });
    } catch {
      accepted = false;
    }
    const review: FormulaReview = {
      candidateId: appended.candidate.id,
      createdAt: new Date().toISOString(),
      decision: accepted ? "accept" : "reject",
      id: createRecordID("review"),
      kind: "deterministic",
      reason: accepted ? "KaTeX syntax accepted" : "KaTeX syntax check failed",
    };
    const checked = await this.resultStore.appendFormulaReview(item, resultID, {
      expectedImageIdentity: appended.formulaCase.imageIdentity,
      expectedRevision: appended.formulaCase.revision,
      review,
    });
    if (!checked) throw new Error("Formula result no longer exists");
    return checked;
  }

  private async recordFailure(
    item: Zotero.Item,
    resultID: string,
    input: FormulaRecognitionInput,
    run: FormulaRun,
  ): Promise<void> {
    try {
      await this.resultStore.recordFormulaRun(item, resultID, {
        expectedImageIdentity: input.imageIdentity,
        expectedRevision: input.caseRevision ?? 0,
        run,
      });
    } catch {
      // A concurrent human edit or image change wins over diagnostic history.
    }
  }

  private requireProfile(
    profileID: string | undefined,
    role: "recognition" | "review",
  ): ProviderProfile {
    const profile = profileID
      ? this.configuration.profiles.get(profileID)
      : this.configuration.profiles.getActive();
    if (!profile) throw new FormulaProviderError("invalid-profile");
    if (!profile.roles.includes(role)) {
      throw new FormulaProviderError("unsupported-capability");
    }
    return profile;
  }

  private async requireCredential(profile: ProviderProfile): Promise<string> {
    const credential = await this.configuration.credentials.get(
      profile.credentialRef,
    );
    if (!credential?.trim()) {
      throw new FormulaProviderError("missing-credential");
    }
    return credential;
  }

  private async callWithRetry<Output>(
    profile: ProviderProfile,
    signal: AbortSignal | undefined,
    operation: () => Promise<Output>,
  ): Promise<Output> {
    return this.withProviderPermits(profile, signal, async () => {
      try {
        const output = await operation();
        throwIfAborted(signal);
        return output;
      } catch (error) {
        if (!shouldRetry(error)) throw error;
        await waitForRetry(error.retryAfterMs as number, signal);
        const output = await operation();
        throwIfAborted(signal);
        return output;
      }
    });
  }

  private async withProviderPermits<Output>(
    profile: ProviderProfile,
    signal: AbortSignal | undefined,
    operation: () => Promise<Output>,
  ): Promise<Output> {
    const releaseGlobal = await this.globalPermits.acquire(signal);
    const poolKey = `${profile.id}:${profile.concurrency}`;
    let pool = this.profilePermits.get(poolKey);
    if (!pool) {
      pool = new AsyncPermitPool(profile.concurrency);
      this.profilePermits.set(poolKey, pool);
    }
    let releaseProfile: (() => void) | undefined;
    try {
      releaseProfile = await pool.acquire(signal);
      throwIfAborted(signal);
      return await operation();
    } finally {
      releaseProfile?.();
      releaseGlobal();
    }
  }
}

function createSuccessfulRun(
  id: string,
  role: FormulaRun["role"],
  profile: ProviderProfile,
  startedAt: string,
  output: RecognitionOutput | ReviewOutput,
): FormulaRun {
  return {
    adapterId: profile.adapterId,
    completedAt: new Date().toISOString(),
    durationMs: output.latencyMs,
    id,
    model: profile.model,
    profileId: profile.id,
    promptVersion: profile.promptVersion,
    ...(output.providerRequestId
      ? { providerRequestId: output.providerRequestId }
      : {}),
    role,
    startedAt,
    ...(output.usage ? { usage: output.usage } : {}),
  };
}

function createFailedRun(
  id: string,
  role: FormulaRun["role"],
  profile: ProviderProfile,
  startedAt: string,
  error: unknown,
): FormulaRun {
  const completedAt = new Date().toISOString();
  return {
    adapterId: profile.adapterId,
    completedAt,
    durationMs: Math.max(0, Date.parse(completedAt) - Date.parse(startedAt)),
    error: normalizeRunError(error),
    id,
    model: profile.model,
    profileId: profile.id,
    promptVersion: profile.promptVersion,
    role,
    startedAt,
  };
}

function normalizeRunError(error: unknown): FormulaRunError {
  if (error instanceof FormulaProviderError) {
    return {
      code: error.code,
      message: error.message,
      retryable: error.code === "rate-limit" || error.code === "unavailable",
    };
  }
  return {
    code: "provider-error",
    message: "Formula provider request failed",
    retryable: false,
  };
}

function shouldRetry(
  error: unknown,
): error is FormulaProviderError & { retryAfterMs: number } {
  return (
    error instanceof FormulaProviderError &&
    (error.code === "rate-limit" || error.code === "unavailable") &&
    typeof error.retryAfterMs === "number" &&
    error.retryAfterMs >= 0 &&
    error.retryAfterMs <= MAX_RETRY_AFTER_MS
  );
}

function waitForRetry(ms: number, signal?: AbortSignal): Promise<void> {
  throwIfAborted(signal);
  return new Promise<void>((resolve, reject) => {
    const timeout = setTimeout(finish, ms);
    const abort = () => {
      clearTimeout(timeout);
      signal?.removeEventListener("abort", abort);
      reject(new OperationCancelledError());
    };
    function finish(): void {
      signal?.removeEventListener("abort", abort);
      resolve();
    }
    signal?.addEventListener("abort", abort, { once: true });
  });
}

function assertExpectedCase(
  formulaCase: FormulaCase,
  expected: Pick<
    ProviderReviewRequest,
    "expectedImageIdentity" | "expectedRevision"
  >,
): void {
  if (formulaCase.imageIdentity !== expected.expectedImageIdentity) {
    throw new Error("Formula image changed before model review");
  }
  if (formulaCase.revision !== expected.expectedRevision) {
    throw new Error("Formula case changed before model review");
  }
}

function cleanReason(value: string | undefined): string | undefined {
  const reason = value?.trim();
  return reason ? reason.slice(0, 10_000) : undefined;
}

function createProviderRequestIdentity(profile: ProviderProfile): string {
  return JSON.stringify([
    profile.id,
    profile.adapterId,
    profile.endpoint,
    profile.model,
    profile.promptVersion,
  ]);
}

function createRecordID(prefix: string): string {
  return `${prefix}-${Date.now().toString(36)}-${Math.random()
    .toString(36)
    .slice(2, 12)}`;
}
