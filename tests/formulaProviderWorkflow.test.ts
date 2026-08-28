import * as assert from "node:assert/strict";
import test from "node:test";
import {
  getFormulaLatexHash,
  getSelectedFormulaCandidate,
  type AppendFormulaCandidateInput,
  type AppendFormulaReviewInput,
  type FormulaCandidate,
  type FormulaCase,
  type RecordFormulaRunInput,
} from "../src/domain/formulaCases";
import { createEmptyFormulaCase } from "../src/services/formula/cases/formulaCaseCodec";
import { MemoryCredentialStore } from "../src/services/formula/credentialStore";
import type { FormulaProviderConfiguration } from "../src/services/formula/formulaProviderConfiguration";
import {
  FormulaProviderWorkflow,
  type FormulaProviderWorkflowStore,
} from "../src/services/formula/formulaProviderWorkflow";
import { ProviderProfileRepository } from "../src/services/formula/providerProfileRepository";
import {
  FormulaProviderError,
  FormulaProviderRegistry,
  type FormulaProviderAdapter,
  type ProviderProfile,
  type RecognitionOutput,
  type ReviewOutput,
} from "../src/services/formula/providers";
import type {
  StoredFigureResult,
  StoredFormulaCandidateAppendResult,
  StoredFormulaDecisionResult,
} from "../src/services/results/figureResultStore";
import { OperationCancelledError } from "../src/utils/cancellation";

const profile: ProviderProfile = {
  adapterId: "openai-compatible",
  concurrency: 1,
  credentialRef: "formula-provider:test",
  displayName: "Test provider",
  endpoint: "https://example.test/v1/messages",
  id: "test-profile",
  model: "formula-test",
  promptVersion: "formula-v1",
  roles: ["recognition", "review"],
  schemaVersion: 1,
  timeoutMs: 10_000,
};

class TestAdapter implements FormulaProviderAdapter {
  public readonly adapterId = profile.adapterId;
  public readonly apiVersion = 1 as const;
  public recognizeCalls = 0;
  public recognitionOutput: RecognitionOutput = {
    latex: "x^2 + y^2",
    latencyMs: 12,
    usage: { inputTokens: 7, outputTokens: 4, totalTokens: 11 },
  };
  public reviewOutput: ReviewOutput = {
    latencyMs: 9,
    revisedLatex: "x^2 + y^2 = z^2",
    verdict: "revise",
  };
  public retryFirstRecognition = false;
  public recognizeOperation?: () => Promise<RecognitionOutput>;

  public async validateProfile() {
    return {
      adapterId: this.adapterId,
      latencyMs: 1,
      model: profile.model,
      valid: true as const,
    };
  }

  public async recognize(): Promise<RecognitionOutput> {
    this.recognizeCalls++;
    if (this.recognizeOperation) return this.recognizeOperation();
    if (this.retryFirstRecognition && this.recognizeCalls === 1) {
      throw new FormulaProviderError("rate-limit", {
        retryAfterMs: 0,
        status: 429,
      });
    }
    return this.recognitionOutput;
  }

  public async review(): Promise<ReviewOutput> {
    return this.reviewOutput;
  }
}

test("provider workflow persists sanitized provenance and requires human approval", async () => {
  const adapter = new TestAdapter();
  const store = new WorkflowMemoryStore();
  const workflow = await createWorkflow(store, adapter);

  const recognized = await workflow.recognize({} as Zotero.Item, "formula-1");

  assert.equal(recognized.formulaCase.status, "provisional");
  assert.equal(recognized.formulaCase.runs.length, 1);
  assert.equal(recognized.formulaCase.reviews[0]?.kind, "deterministic");
  assert.equal(recognized.formulaCase.reviews[0]?.decision, "accept");
  assert.equal(recognized.formulaCase.runs[0]?.usage?.totalTokens, 11);
  assert.doesNotMatch(JSON.stringify(recognized.formulaCase), /secret-key/);

  const reviewed = await workflow.review({} as Zotero.Item, {
    candidateID: recognized.candidate.id,
    expectedImageIdentity: recognized.formulaCase.imageIdentity,
    expectedRevision: recognized.formulaCase.revision,
    resultID: "formula-1",
  });

  assert.equal(reviewed.formulaCase.status, "needs-human");
  assert.equal(reviewed.formulaCase.reviews.at(-1)?.kind, "model");
  assert.equal(reviewed.formulaCase.reviews.at(-1)?.decision, "revise");
  assert.equal(
    getSelectedFormulaCandidate(reviewed.formulaCase)?.latex,
    "x^2 + y^2 = z^2",
  );
  assert.equal(
    reviewed.formulaCase.reviews.some(({ kind }) => kind === "human"),
    false,
  );
});

test("provider workflow retries only an explicit retry-after 429", async () => {
  const adapter = new TestAdapter();
  adapter.retryFirstRecognition = true;
  const workflow = await createWorkflow(new WorkflowMemoryStore(), adapter);

  await workflow.recognize({} as Zotero.Item, "formula-1");

  assert.equal(adapter.recognizeCalls, 2);
});

test("provider request identity binds model and prompt without credentials", async () => {
  const workflow = await createWorkflow(
    new WorkflowMemoryStore(),
    new TestAdapter(),
  );

  const identity = workflow.getRecognitionRequestIdentity(profile.id);
  const reviewIdentity = workflow.getReviewRequestIdentity(profile.id);

  assert.deepEqual(JSON.parse(identity), [
    profile.id,
    profile.adapterId,
    profile.endpoint,
    profile.model,
    profile.promptVersion,
  ]);
  assert.doesNotMatch(identity, /secret-key|credentialRef/);
  assert.equal(reviewIdentity, identity);
});

test("does not persist provider output that arrives after cancellation", async () => {
  const adapter = new TestAdapter();
  const output = deferred<RecognitionOutput>();
  adapter.recognizeOperation = () => output.promise;
  const store = new WorkflowMemoryStore();
  const workflow = await createWorkflow(store, adapter);
  const controller = new AbortController();

  const pending = workflow.recognize({} as Zotero.Item, "formula-1", {
    signal: controller.signal,
  });
  while (adapter.recognizeCalls === 0) await Promise.resolve();
  controller.abort();
  output.resolve(adapter.recognitionOutput);

  await assert.rejects(pending, OperationCancelledError);
  assert.equal(store.candidateWrites, 0);
  assert.equal(store.failureWrites, 0);
});

async function createWorkflow(
  store: FormulaProviderWorkflowStore,
  adapter: FormulaProviderAdapter,
): Promise<FormulaProviderWorkflow> {
  let profileDocument: string | undefined;
  let activeProfileID: string | undefined;
  let validatedProfileID: string | undefined;
  const profiles = new ProviderProfileRepository({
    getActiveProfileID: () => activeProfileID,
    getProfiles: () => profileDocument,
    getValidatedProfileID: () => validatedProfileID,
    setActiveProfileID: (value) => {
      activeProfileID = value;
    },
    setProfiles: (value) => {
      profileDocument = value;
    },
    setValidatedProfileID: (value) => {
      validatedProfileID = value;
    },
  });
  profiles.upsert(profile);
  profiles.setActive(profile.id);
  const credentials = new MemoryCredentialStore();
  await credentials.set(profile.credentialRef, "secret-key");
  const configuration: FormulaProviderConfiguration = {
    credentials,
    profiles,
    providers: new FormulaProviderRegistry([adapter]),
  };
  return new FormulaProviderWorkflow(store, configuration);
}

class WorkflowMemoryStore implements FormulaProviderWorkflowStore {
  public candidateWrites = 0;
  public failureWrites = 0;
  private formulaCase: FormulaCase = createEmptyFormulaCase(
    "formula-1",
    "image-identity-1",
    "2026-08-27T00:00:00.000Z",
  );
  private result: StoredFigureResult = {
    comment: "Formula",
    id: "formula-1",
    imageFile: "formula-1.png",
    imagePath: "C:/safe/formula-1.png",
    kind: "formula",
    pageIndex: 0,
    pageLabel: "1",
    rect: [1, 2, 3, 4],
    tag: "Formula 1",
  };

  public async readFormulaRecognitionInput() {
    return {
      caseRevision: this.formulaCase.revision,
      image: new Uint8Array([1, 2, 3]),
      imageIdentity: this.formulaCase.imageIdentity,
      latex: getSelectedFormulaCandidate(this.formulaCase)?.latex ?? null,
      result: this.result,
    };
  }

  public async readFormulaCase(): Promise<FormulaCase> {
    return this.formulaCase;
  }

  public async appendFormulaCandidate(
    _item: Zotero.Item,
    _resultID: string,
    input: AppendFormulaCandidateInput,
  ): Promise<StoredFormulaCandidateAppendResult> {
    this.candidateWrites++;
    assert.equal(input.expectedRevision, this.formulaCase.revision);
    const candidate: FormulaCandidate = {
      createdAt: "2026-08-27T00:00:01.000Z",
      id: `candidate-${this.formulaCase.candidates.length + 1}`,
      imageIdentity: input.expectedImageIdentity,
      latex: input.latex,
      normalizedHash: getFormulaLatexHash(input.latex),
      source: input.source,
      ...(input.run ? { runId: input.run.id } : {}),
      ...(input.supersedesCandidateId
        ? { supersedesCandidateId: input.supersedesCandidateId }
        : {}),
    };
    this.formulaCase = {
      ...this.formulaCase,
      candidates: [...this.formulaCase.candidates, candidate],
      revision: this.formulaCase.revision + 1,
      runs: input.run
        ? [...this.formulaCase.runs, input.run]
        : this.formulaCase.runs,
      selectedCandidateId: candidate.id,
      status: "provisional",
      updatedAt: candidate.createdAt,
    };
    this.result = { ...this.result, latex: candidate.latex };
    return { candidate, formulaCase: this.formulaCase, result: this.result };
  }

  public async appendFormulaReview(
    _item: Zotero.Item,
    _resultID: string,
    input: AppendFormulaReviewInput,
  ): Promise<StoredFormulaDecisionResult> {
    assert.equal(input.expectedRevision, this.formulaCase.revision);
    const runs =
      input.run && !this.formulaCase.runs.some(({ id }) => id === input.run?.id)
        ? [...this.formulaCase.runs, input.run]
        : this.formulaCase.runs;
    this.formulaCase = {
      ...this.formulaCase,
      revision: this.formulaCase.revision + 1,
      reviews: [...this.formulaCase.reviews, input.review],
      runs,
      status:
        input.review.decision === "accept" ? "provisional" : "needs-human",
      updatedAt: input.review.createdAt,
    };
    return { formulaCase: this.formulaCase, result: this.result };
  }

  public async recordFormulaRun(
    _item: Zotero.Item,
    _resultID: string,
    input: RecordFormulaRunInput,
  ): Promise<StoredFormulaDecisionResult> {
    this.failureWrites++;
    this.formulaCase = {
      ...this.formulaCase,
      revision: this.formulaCase.revision + 1,
      runs: [...this.formulaCase.runs, input.run],
      status: "needs-human",
      updatedAt: input.run.completedAt,
    };
    return { formulaCase: this.formulaCase, result: this.result };
  }
}

function deferred<Value>(): {
  promise: Promise<Value>;
  resolve(value: Value): void;
} {
  let resolve!: (value: Value) => void;
  const promise = new Promise<Value>((next) => {
    resolve = next;
  });
  return { promise, resolve };
}
