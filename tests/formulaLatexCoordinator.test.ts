import * as assert from "node:assert/strict";
import test from "node:test";
import type { FormulaLatexPlatform } from "../src/platform/zotero/formulaLatex";
import type { FormulaCase } from "../src/domain/formulaCases";
import {
  FormulaLatexCoordinator,
  type FormulaLatexBatchProgress,
} from "../src/services/formula/formulaLatexCoordinator";
import { FormulaProviderError } from "../src/services/formula/providers/errors";
import type {
  FormulaRecognitionInput,
  StoredFigureResult,
  StoredFormulaDecisionResult,
} from "../src/services/results/figureResultStore";
import { OperationCancelledError } from "../src/utils/cancellation";

test("converts uncached formulae across libraries with bounded failures", async () => {
  const first = attachment(1, "FIRST");
  const second = attachment(2, "SECOND");
  const results = new Map<string, StoredFigureResult[]>([
    [
      first.key,
      [
        formula("formula-1", 1),
        formula("formula-2", 2),
        { ...formula("cached", 9), latex: "x" },
        { ...formula("figure", 8), kind: "figure" },
      ],
    ],
    [second.key, [formula("formula-3", 3)]],
  ]);
  const errors: Error[] = [];
  const updates: string[] = [];
  let active = 0;
  let maximumActive = 0;
  const platform: FormulaLatexPlatform = {
    getAttachment: async (libraryID, key) =>
      libraryID === 1 && key === "MISSING"
        ? false
        : libraryID === 1
          ? first
          : second,
    listLibraries: () => [{ id: 1 }, { id: 2 }],
    logError: (error) => errors.push(error),
  };
  const store = {
    list: async (item: Zotero.Item) => results.get(item.key) ?? [],
    listIndexedAttachmentKeys: async (libraryID: number) =>
      libraryID === 1 ? ["FIRST", "MISSING"] : ["SECOND"],
    readFormulaLatexState: async () => undefined,
    readFormulaRecognitionInput: async (
      item: Zotero.Item,
      resultID: string,
    ) => {
      const result = results.get(item.key)?.find(({ id }) => id === resultID);
      return result ? recognitionInput(result) : undefined;
    },
    updateFormulaLatex: async (
      item: Zotero.Item,
      resultID: string,
      latex: string,
    ) => {
      const result = results.get(item.key)?.find(({ id }) => id === resultID);
      if (!result) return undefined;
      const updated = { ...result, latex };
      updates.push(resultID);
      return updated;
    },
  };
  const coordinator = new FormulaLatexCoordinator(store, {
    getApiKey: () => "key",
    platform,
    recognize: async (image) => {
      active++;
      maximumActive = Math.max(maximumActive, active);
      await new Promise((resolve) => setTimeout(resolve, 0));
      active--;
      if (image[0] === 3) {
        throw new Error(
          "Authorization: Bearer secret-key; data:image/png;base64,private-image",
        );
      }
      return `x_${image[0]}`;
    },
  });
  const progress: FormulaLatexBatchProgress[] = [];

  const summary = await coordinator.recognizeStoredFormulae((update) =>
    progress.push(update),
  );

  assert.deepEqual(summary, {
    failed: 1,
    representativeFailure: {
      code: "recognition-failed",
      message: "Formula recognition failed",
    },
    succeeded: 2,
    total: 3,
  });
  assert.deepEqual(updates.sort(), ["formula-1", "formula-2"]);
  assert.equal(maximumActive, 2);
  assert.equal(errors.length, 1);
  assert.equal(errors[0].message, "Formula recognition failed");
  assert.doesNotMatch(JSON.stringify({ errors, progress, summary }), /secret/i);
  assert.doesNotMatch(JSON.stringify({ errors, progress, summary }), /base64/i);
  assert.equal(progress[0].phase, "scanning");
  assert.deepEqual(progress[1], {
    completed: 0,
    failed: 0,
    phase: "recognizing",
    succeeded: 0,
    total: 3,
  });
  assert.equal(progress.at(-1)?.completed, 3);
  assert.deepEqual(progress.at(-1)?.representativeFailure, {
    code: "recognition-failed",
    message: "Formula recognition failed",
  });
});

test("discloses the estimated batch request count before provider calls", async () => {
  const item = attachment(1, "FIRST");
  const pending = formula("formula-1", 1);
  const coordinator = new FormulaLatexCoordinator(
    {
      list: async () => [pending],
      listIndexedAttachmentKeys: async () => [item.key],
      readFormulaLatexState: async () => undefined,
      readFormulaRecognitionInput: async () =>
        assert.fail("declined batch must not read provider input"),
      updateFormulaLatex: async () =>
        assert.fail("declined batch must not persist provider output"),
    },
    {
      platform: {
        getAttachment: async () => item,
        listLibraries: () => [{ id: 1 }],
        logError: (error) => assert.fail(error.message),
      },
      recognize: async () =>
        assert.fail("declined batch must not call a provider"),
    },
  );
  let estimatedRequests = 0;

  await assert.rejects(
    coordinator.recognizeStoredFormulae(undefined, undefined, ({ total }) => {
      estimatedRequests = total;
      return false;
    }),
    OperationCancelledError,
  );

  assert.equal(estimatedRequests, 1);
});

test("recognizes only selected current formulae and forwards the selected profile", async () => {
  const item = attachment(1, "FIRST");
  const pending = formula("pending", 1);
  const cached = { ...formula("cached", 2), latex: "already-done" };
  const figure = { ...formula("figure", 3), kind: "figure" as const };
  let listCalls = 0;
  let attachmentCalls = 0;
  const profileIDs: Array<string | undefined> = [];
  const coordinator = new FormulaLatexCoordinator(
    {
      list: async () => {
        listCalls++;
        return [pending, cached, figure];
      },
      listIndexedAttachmentKeys: async () =>
        assert.fail("selected recognition must not scan the library index"),
      readFormulaLatexState: async () => undefined,
      readFormulaRecognitionInput: async (_item, resultID) => {
        const result = [pending, cached, figure].find(
          ({ id }) => id === resultID,
        );
        return result ? recognitionInput(result) : undefined;
      },
      updateFormulaLatex: async () =>
        assert.fail("provider workflow owns selected recognition writes"),
    },
    {
      platform: {
        getAttachment: async (libraryID, key) => {
          attachmentCalls++;
          return libraryID === 1 && key === item.key ? item : false;
        },
        listLibraries: () => [],
        logError: (error) => assert.fail(error.message),
      },
      providerWorkflow: {
        recognizeInput: async (_item, resultID, input, options) => {
          profileIDs.push(options?.profileID);
          return {
            result: { ...input.result, latex: `recognized:${resultID}` },
          } as never;
        },
      },
    },
  );
  let disclosed = 0;

  const summary = await coordinator.recognizeStoredFormulaTargets(
    [
      { attachmentKey: item.key, libraryID: 1, resultID: pending.id },
      { attachmentKey: item.key, libraryID: 1, resultID: pending.id },
      { attachmentKey: item.key, libraryID: 1, resultID: cached.id },
      { attachmentKey: item.key, libraryID: 1, resultID: figure.id },
      { attachmentKey: item.key, libraryID: 1, resultID: "missing" },
    ],
    {
      confirmRequests: ({ total }) => {
        disclosed = total;
        return true;
      },
      profileID: "deepseek-vision",
    },
  );

  assert.deepEqual(summary, { failed: 0, succeeded: 1, total: 1 });
  assert.equal(disclosed, 1);
  assert.equal(attachmentCalls, 1);
  assert.equal(listCalls, 1);
  assert.deepEqual(profileIDs, ["deepseek-vision"]);
});

test("exposes a stable provider failure without trusting an error message", async () => {
  const item = attachment(1, "FIRST");
  const pending = formula("pending", 1);
  const errors: Error[] = [];
  const progress: FormulaLatexBatchProgress[] = [];
  const unsafeError = new FormulaProviderError("missing-credential");
  unsafeError.message =
    "Authorization: Bearer secret-key; data:image/png;base64,private-image";
  const coordinator = new FormulaLatexCoordinator(
    {
      list: async () => [pending],
      listIndexedAttachmentKeys: async () => [],
      readFormulaLatexState: async () => undefined,
      readFormulaRecognitionInput: async () => recognitionInput(pending),
      updateFormulaLatex: async () =>
        assert.fail("failed recognition must not persist output"),
    },
    {
      platform: {
        getAttachment: async () => item,
        listLibraries: () => [],
        logError: (error) => errors.push(error),
      },
      providerWorkflow: {
        recognizeInput: async () => {
          throw unsafeError;
        },
      },
    },
  );

  const summary = await coordinator.recognizeStoredFormulaTargets(
    [{ attachmentKey: item.key, libraryID: 1, resultID: pending.id }],
    { onProgress: (update) => progress.push(update) },
  );

  assert.deepEqual(summary, {
    failed: 1,
    representativeFailure: {
      code: "missing-credential",
      message: "Provider credential is missing",
    },
    succeeded: 0,
    total: 1,
  });
  assert.deepEqual(progress.at(-1)?.representativeFailure, {
    code: "missing-credential",
    message: "Provider credential is missing",
  });
  assert.equal(errors[0]?.message, "Provider credential is missing");
  assert.doesNotMatch(JSON.stringify({ errors, progress, summary }), /secret/i);
  assert.doesNotMatch(JSON.stringify({ errors, progress, summary }), /base64/i);
});

test("forced recognition overwrites cached LaTeX and publishes the update", async () => {
  const item = attachment(1, "FIRST");
  const cached = { ...formula("cached", 1), latex: "old" };
  const updates: string[] = [];
  const store = {
    list: async () => [cached],
    listIndexedAttachmentKeys: async () => [],
    readFormulaLatexState: async () => undefined,
    readFormulaRecognitionInput: async () => recognitionInput(cached),
    updateFormulaLatex: async (
      _item: Zotero.Item,
      _resultID: string,
      latex: string,
    ) => ({ ...cached, latex }),
  };
  let calls = 0;
  const coordinator = new FormulaLatexCoordinator(store, {
    getApiKey: () => "key",
    platform: {
      getAttachment: async () => false,
      listLibraries: () => [],
      logError: (error) => assert.fail(error.message),
    },
    recognize: async () => {
      calls++;
      return "new";
    },
  });
  coordinator.subscribe(({ result }) => updates.push(result.latex ?? ""));

  assert.equal((await coordinator.recognize(item, cached)).latex, "old");
  assert.equal(calls, 0);
  assert.equal(
    (
      await coordinator.recognize(item, cached, {
        force: true,
        operationNonce: "forced-cache-refresh",
      })
    ).latex,
    "new",
  );
  assert.equal(calls, 1);
  assert.deepEqual(updates, ["new"]);
});

test("uses candidate append with image and revision CAS when available", async () => {
  const item = attachment(1, "FIRST");
  const approved = { ...formula("approved", 1), latex: "approved-latex" };
  const writes: Array<Record<string, unknown>> = [];
  const coordinator = new FormulaLatexCoordinator(
    {
      appendFormulaCandidate: async (_item, _resultID, input) => {
        writes.push(input);
        return { result: approved };
      },
      list: async () => [approved],
      listIndexedAttachmentKeys: async () => [],
      readFormulaLatexState: async () => undefined,
      readFormulaRecognitionInput: async () => ({
        ...recognitionInput(approved),
        caseRevision: 7,
      }),
      updateFormulaLatex: async () =>
        assert.fail("legacy overwrite must not be used"),
    },
    {
      getApiKey: () => "key",
      platform: emptyPlatform(),
      recognize: async () => "independent-candidate",
    },
  );

  const result = await coordinator.recognize(item, approved, {
    force: true,
    operationNonce: "independent-approved-candidate",
  });

  assert.equal(result.latex, "approved-latex");
  assert.deepEqual(writes, [
    {
      expectedImageIdentity: "identity:/images/1.png",
      expectedRevision: 7,
      latex: "independent-candidate",
      source: "recognition",
    },
  ]);
});

test("does not overwrite a manual edit made during cloud recognition", async () => {
  const item = attachment(1, "FIRST");
  let current = { ...formula("cached", 1), latex: "old" };
  let finishRecognition!: (latex: string) => void;
  let markStarted!: () => void;
  const started = new Promise<void>((resolve) => {
    markStarted = resolve;
  });
  const recognition = new Promise<string>((resolve) => {
    finishRecognition = resolve;
  });
  const store = {
    list: async () => [current],
    listIndexedAttachmentKeys: async () => [],
    readFormulaLatexState: async () => undefined,
    readFormulaRecognitionInput: async () => recognitionInput(current),
    updateFormulaLatex: async (
      _item: Zotero.Item,
      _resultID: string,
      latex: string,
      _expectedImageIdentity?: string,
      expectedLatex?: string | null,
    ) => {
      if (
        expectedLatex !== undefined &&
        (current.latex ?? null) !== expectedLatex
      ) {
        throw new Error("Formula LaTeX changed during recognition");
      }
      current = { ...current, latex };
      return current;
    },
  };
  const coordinator = new FormulaLatexCoordinator(store, {
    getApiKey: () => "key",
    platform: {
      getAttachment: async () => false,
      listLibraries: () => [],
      logError: (error) => assert.fail(error.message),
    },
    recognize: async () => {
      markStarted();
      return recognition;
    },
  });

  const cloudUpdate = coordinator.recognize(item, current, {
    force: true,
    operationNonce: "manual-edit-race",
  });
  await started;
  await coordinator.update(item, current.id, "manual");
  finishRecognition("cloud");

  await assert.rejects(cloudUpdate, /LaTeX changed during recognition/);
  assert.equal(current.latex, "manual");
});

test("does not save an editor snapshot after the formula image changes", async () => {
  const item = attachment(1, "FIRST");
  let current = { ...formula("cached", 1), latex: "old" };
  let imageIdentity = "old-image";
  const coordinator = new FormulaLatexCoordinator(
    {
      list: async () => [current],
      listIndexedAttachmentKeys: async () => [],
      readFormulaLatexState: async () => ({
        imageIdentity,
        latex: current.latex,
        result: current,
      }),
      readFormulaRecognitionInput: async () => recognitionInput(current),
      updateFormulaLatex: async (
        _item,
        _resultID,
        latex,
        expectedImageIdentity,
        expectedLatex,
      ) => {
        if (expectedImageIdentity !== imageIdentity) {
          throw new Error("Formula image changed during LaTeX editing");
        }
        if (expectedLatex !== current.latex) {
          throw new Error("Formula LaTeX changed during editing");
        }
        current = { ...current, latex };
        return current;
      },
    },
    { platform: emptyPlatform() },
  );

  const edit = await coordinator.prepareEdit(item, current.id);
  assert.ok(edit);
  imageIdentity = "new-image";

  await assert.rejects(
    coordinator.update(item, current.id, "manual", edit),
    /image changed/,
  );
  assert.equal(current.latex, "old");
});

test("dispose cancels active recognition as OperationCancelledError", async () => {
  const item = attachment(1, "FIRST");
  const result = formula("formula", 1);
  let markStarted!: () => void;
  const started = new Promise<void>((resolve) => {
    markStarted = resolve;
  });
  const coordinator = new FormulaLatexCoordinator(
    {
      list: async () => [result],
      listIndexedAttachmentKeys: async () => [],
      readFormulaLatexState: async () => undefined,
      readFormulaRecognitionInput: async () => recognitionInput(result),
      updateFormulaLatex: async () => assert.fail("cancelled result was saved"),
    },
    {
      getApiKey: () => "key",
      platform: {
        getAttachment: async () => false,
        listLibraries: () => [],
        logError: (error) => assert.fail(error.message),
      },
      recognize: async (_image, _key, options) => {
        markStarted();
        return new Promise<string>((_resolve, reject) => {
          const abort = () =>
            reject(new DOMException("Request aborted", "AbortError"));
          if (options?.signal?.aborted) abort();
          else
            options?.signal?.addEventListener("abort", abort, { once: true });
        });
      },
    },
  );

  const pending = coordinator.recognize(item, result);
  await started;
  coordinator.dispose();

  await assert.rejects(pending, OperationCancelledError);
});

test("rejects cloud output when the formula image changes at the same geometry", async () => {
  const item = attachment(1, "FIRST");
  const result = formula("formula", 1);
  let imageIdentity = "old-image";
  let finishRecognition!: (latex: string) => void;
  let markStarted!: () => void;
  const started = new Promise<void>((resolve) => {
    markStarted = resolve;
  });
  const recognition = new Promise<string>((resolve) => {
    finishRecognition = resolve;
  });
  const coordinator = new FormulaLatexCoordinator(
    {
      list: async () => [result],
      listIndexedAttachmentKeys: async () => [],
      readFormulaLatexState: async () => undefined,
      readFormulaRecognitionInput: async () => ({
        ...recognitionInput(result),
        imageIdentity,
      }),
      updateFormulaLatex: async (
        _item,
        _resultID,
        _latex,
        expectedImageIdentity,
      ) => {
        if (expectedImageIdentity !== imageIdentity) {
          throw new Error("Formula image changed during LaTeX recognition");
        }
        return { ...result, latex: "cloud" };
      },
    },
    {
      getApiKey: () => "key",
      platform: {
        getAttachment: async () => false,
        listLibraries: () => [],
        logError: (error) => assert.fail(error.message),
      },
      recognize: async () => {
        markStarted();
        return recognition;
      },
    },
  );

  const pending = coordinator.recognize(item, result);
  await started;
  imageIdentity = "new-image";
  finishRecognition("cloud");

  await assert.rejects(pending, /image changed/);
});

test("does not overwrite a manual edit made while forced recognition is queued", async () => {
  const item = attachment(1, "FIRST");
  const first = formula("first", 1);
  const second = formula("second", 2);
  const target = { ...formula("target", 3), latex: "old" };
  const current = new Map(
    [first, second, target].map((result) => [result.id, result]),
  );
  const blockers = new Map([
    [1, createDeferred<string>()],
    [2, createDeferred<string>()],
  ]);
  const started = new Set<number>();
  const coordinator = new FormulaLatexCoordinator(
    {
      list: async () => [...current.values()],
      listIndexedAttachmentKeys: async () => [],
      readFormulaLatexState: async () => undefined,
      readFormulaRecognitionInput: async (_item, resultID) => {
        const result = current.get(resultID);
        return result ? recognitionInput(result) : undefined;
      },
      updateFormulaLatex: async (
        _item,
        resultID,
        latex,
        _expectedImageIdentity,
        expectedLatex,
      ) => {
        const result = current.get(resultID);
        if (!result) return undefined;
        if (
          expectedLatex !== undefined &&
          (result.latex ?? null) !== expectedLatex
        ) {
          throw new Error("Formula LaTeX changed during recognition");
        }
        const updated = { ...result, latex };
        current.set(resultID, updated);
        return updated;
      },
    },
    {
      getApiKey: () => "key",
      platform: emptyPlatform(),
      recognize: async (image) => {
        const imageNumber = image[0];
        started.add(imageNumber);
        return (await blockers.get(imageNumber)?.promise) ?? "cloud";
      },
    },
  );

  const firstRequest = coordinator.recognize(item, first);
  const secondRequest = coordinator.recognize(item, second);
  await waitFor(() => started.size === 2);
  const queued = coordinator.recognize(item, target, {
    force: true,
    operationNonce: "queued-force-race",
  });
  await coordinator.update(item, target.id, "manual");
  blockers.get(1)!.resolve("first-latex");

  await assert.rejects(queued, /LaTeX changed during recognition/);
  assert.equal(current.get(target.id)?.latex, "manual");
  blockers.get(2)!.resolve("second-latex");
  await Promise.all([firstRequest, secondRequest]);
});

test("cancels one shared recognition waiter without aborting the other", async () => {
  const item = attachment(1, "FIRST");
  const result = formula("shared", 1);
  const recognition = createDeferred<string>();
  let recognitionSignal: AbortSignal | undefined;
  const coordinator = new FormulaLatexCoordinator(
    {
      list: async () => [result],
      listIndexedAttachmentKeys: async () => [],
      readFormulaLatexState: async () => undefined,
      readFormulaRecognitionInput: async () => recognitionInput(result),
      updateFormulaLatex: async (_item, _id, latex) => ({ ...result, latex }),
    },
    {
      getApiKey: () => "key",
      platform: emptyPlatform(),
      recognize: async (_image, _key, options) => {
        recognitionSignal = options?.signal;
        return await recognition.promise;
      },
      resolveRecognitionProfileID: (requested) => requested ?? "active-profile",
    },
  );

  const original = coordinator.recognize(item, result);
  await waitFor(() => recognitionSignal !== undefined);
  const controller = new AbortController();
  const joined = coordinator.recognize(item, result, {
    profileID: "active-profile",
    signal: controller.signal,
  });
  controller.abort();

  await assert.rejects(joined, OperationCancelledError);
  assert.equal(recognitionSignal?.aborted, false);
  recognition.resolve("shared-latex");
  assert.equal((await original).latex, "shared-latex");
});

test("uses an explicit nonce to keep intentional re-recognition independent", async () => {
  const item = attachment(1, "FIRST");
  const result = { ...formula("approved", 1), latex: "approved" };
  const requests = [createDeferred<string>(), createDeferred<string>()];
  let calls = 0;
  const coordinator = new FormulaLatexCoordinator(
    {
      list: async () => [result],
      listIndexedAttachmentKeys: async () => [],
      readFormulaLatexState: async () => undefined,
      readFormulaRecognitionInput: async () => ({
        ...recognitionInput(result),
        caseRevision: 4,
      }),
      updateFormulaLatex: async (_item, _id, latex) => ({ ...result, latex }),
    },
    {
      getApiKey: () => "key",
      platform: emptyPlatform(),
      recognize: async () => requests[calls++].promise,
    },
  );

  const first = coordinator.recognize(item, result, {
    force: true,
    operationNonce: "review-rerun-1",
  });
  const second = coordinator.recognize(item, result, {
    force: true,
    operationNonce: "review-rerun-2",
  });
  await waitFor(() => calls === 2);
  requests[0].resolve("first");
  requests[1].resolve("second");

  assert.equal((await first).latex, "first");
  assert.equal((await second).latex, "second");
});

test("does not coalesce requests after a provider profile changes in place", async () => {
  const item = attachment(1, "FIRST");
  const result = formula("profile-edit", 1);
  const requests = [createDeferred<never>(), createDeferred<never>()];
  let providerIdentity = "profile:adapter-a:model-a:formula-v1";
  let calls = 0;
  const coordinator = new FormulaLatexCoordinator(
    {
      list: async () => [result],
      listIndexedAttachmentKeys: async () => [],
      readFormulaLatexState: async () => undefined,
      readFormulaRecognitionInput: async () => recognitionInput(result),
      updateFormulaLatex: async () =>
        assert.fail("provider workflow owns recognition writes"),
    },
    {
      platform: emptyPlatform(),
      providerWorkflow: {
        getRecognitionRequestIdentity: () => providerIdentity,
        recognizeInput: async () => requests[calls++].promise,
      },
      resolveRecognitionProfileID: () => "same-profile-id",
    },
  );

  const first = coordinator.recognize(item, result);
  await waitFor(() => calls === 1);
  providerIdentity = "profile:adapter-a:model-b:formula-v1";
  const second = coordinator.recognize(item, result);
  await waitFor(() => calls === 2);

  requests[0].resolve({ result: { ...result, latex: "first" } } as never);
  requests[1].resolve({ result: { ...result, latex: "second" } } as never);
  assert.equal((await first).latex, "first");
  assert.equal((await second).latex, "second");
});

test("aborts recognition when its final waiter is cancelled", async () => {
  const item = attachment(1, "FIRST");
  const result = formula("only-waiter", 1);
  let recognitionSignal: AbortSignal | undefined;
  const coordinator = new FormulaLatexCoordinator(
    {
      list: async () => [result],
      listIndexedAttachmentKeys: async () => [],
      readFormulaLatexState: async () => undefined,
      readFormulaRecognitionInput: async () => recognitionInput(result),
      updateFormulaLatex: async () => assert.fail("cancelled output was saved"),
    },
    {
      getApiKey: () => "key",
      platform: emptyPlatform(),
      recognize: async (_image, _key, options) => {
        recognitionSignal = options?.signal;
        return await new Promise<string>((_resolve, reject) => {
          const abort = () =>
            reject(new DOMException("Request aborted", "AbortError"));
          if (options?.signal?.aborted) abort();
          else
            options?.signal?.addEventListener("abort", abort, { once: true });
        });
      },
    },
  );
  const controller = new AbortController();
  const request = coordinator.recognize(item, result, {
    signal: controller.signal,
  });
  await waitFor(() => recognitionSignal !== undefined);

  controller.abort();

  await assert.rejects(request, OperationCancelledError);
  assert.equal(recognitionSignal?.aborted, true);
});

test("starts a fresh request instead of joining an aborted active request", async () => {
  const item = attachment(1, "FIRST");
  const result = formula("cancel-rejoin", 1);
  const requests = [createDeferred<string>(), createDeferred<string>()];
  let calls = 0;
  const coordinator = new FormulaLatexCoordinator(
    {
      list: async () => [result],
      listIndexedAttachmentKeys: async () => [],
      readFormulaLatexState: async () => undefined,
      readFormulaRecognitionInput: async () => recognitionInput(result),
      updateFormulaLatex: async (_item, _id, latex) => ({ ...result, latex }),
    },
    {
      getApiKey: () => "key",
      platform: emptyPlatform(),
      recognize: async () => requests[calls++].promise,
    },
  );
  const controller = new AbortController();
  const cancelled = coordinator.recognize(item, result, {
    signal: controller.signal,
  });
  await waitFor(() => calls === 1);
  controller.abort();
  await assert.rejects(cancelled, OperationCancelledError);

  const retry = coordinator.recognize(item, result);
  await waitFor(() => calls === 2);
  requests[1].resolve("retry-latex");
  assert.equal((await retry).latex, "retry-latex");
  requests[0].resolve("cancelled-latex");
});

test("releases recognition permits and in-flight entries through 10 cancel-retry rounds", async () => {
  const item = attachment(1, "FIRST");
  const result = formula("cancel-retry", 1);
  let calls = 0;
  let recognitionSignal: AbortSignal | undefined;
  const coordinator = new FormulaLatexCoordinator(
    {
      list: async () => [result],
      listIndexedAttachmentKeys: async () => [],
      readFormulaLatexState: async () => undefined,
      readFormulaRecognitionInput: async () => recognitionInput(result),
      updateFormulaLatex: async () =>
        assert.fail("a cancelled retry persisted provider output"),
    },
    {
      getApiKey: () => "key",
      platform: emptyPlatform(),
      recognize: async (_image, _key, options) => {
        calls++;
        recognitionSignal = options?.signal;
        return await new Promise<string>((_resolve, reject) => {
          const abort = () =>
            reject(new DOMException("Request aborted", "AbortError"));
          if (options?.signal?.aborted) abort();
          else
            options?.signal?.addEventListener("abort", abort, { once: true });
        });
      },
    },
  );
  const diagnostics = coordinator as unknown as {
    active: Map<string, unknown>;
    permits: { activeCount: number; pendingCount: number };
  };

  for (let round = 0; round < 10; round++) {
    recognitionSignal = undefined;
    const controller = new AbortController();
    const pending = coordinator.recognize(item, result, {
      signal: controller.signal,
    });
    await waitFor(() => recognitionSignal !== undefined);
    assert.equal(diagnostics.permits.activeCount, 1);

    controller.abort();
    await assert.rejects(pending, OperationCancelledError);
    await waitFor(() => diagnostics.active.size === 0);

    assert.equal(
      diagnostics.permits.activeCount,
      0,
      `round ${round + 1} leaked a provider permit`,
    );
    assert.equal(
      diagnostics.permits.pendingCount,
      0,
      `round ${round + 1} leaked a queued permit`,
    );
    assert.equal(
      diagnostics.active.size,
      0,
      `round ${round + 1} leaked an in-flight recognition`,
    );
  }

  assert.equal(calls, 10, "every explicit retry reached the provider once");
  coordinator.dispose();
});

test("does not republish unchanged formula snapshots when recognition is disabled", async () => {
  const item = attachment(1, "FIRST");
  const empty = formula("empty", 1);
  const cached = { ...formula("cached", 2), latex: "x" };
  const figure = { ...formula("figure", 3), kind: "figure" as const };
  const published: string[] = [];
  let listed = false;
  const coordinator = new FormulaLatexCoordinator(
    {
      list: async () => {
        listed = true;
        return [empty, cached, figure];
      },
      listIndexedAttachmentKeys: async () => [],
      readFormulaLatexState: async () => undefined,
      readFormulaRecognitionInput: async () =>
        assert.fail("automatic recognition is disabled"),
      updateFormulaLatex: async () =>
        assert.fail("automatic recognition is disabled"),
    },
    {
      isAutoRecognitionEnabled: () => false,
      platform: emptyPlatform(),
      recognize: async () => assert.fail("automatic recognition is disabled"),
    },
  );
  coordinator.subscribe(({ result }) => published.push(result.id));

  coordinator.recognizeAttachment(item);
  await waitFor(() => listed);

  assert.deepEqual(published, []);
});

test("does not loop automatic recognition after a provider failure", async () => {
  const item = attachment(1, "FIRST");
  const empty = formula("auto-failure", 1);
  const errors: Error[] = [];
  let calls = 0;
  const coordinator = new FormulaLatexCoordinator(
    {
      list: async () => [empty],
      listIndexedAttachmentKeys: async () => [],
      readFormulaLatexState: async () => undefined,
      readFormulaRecognitionInput: async () => recognitionInput(empty),
      updateFormulaLatex: async () =>
        assert.fail("failed provider output must not be saved"),
    },
    {
      isAutoRecognitionEnabled: () => true,
      platform: { ...emptyPlatform(), logError: (error) => errors.push(error) },
      recognize: async () => {
        calls++;
        throw new Error("provider unavailable");
      },
    },
  );

  coordinator.recognizeAttachment(item);
  await waitFor(() => errors.length === 1);
  coordinator.recognizeAttachment(item);
  await new Promise<void>((resolve) => setImmediate(resolve));
  await new Promise<void>((resolve) => setImmediate(resolve));

  assert.equal(calls, 1);
  assert.equal(errors.length, 1);
});

test("coalesces model review across two windows while cancelling waiters independently", async () => {
  const item = attachment(1, "REVIEW");
  const result = formula("review-result", 7);
  const formulaCase: FormulaCase = {
    candidates: [
      {
        createdAt: "2026-08-28T00:00:00.000Z",
        id: "candidate-1",
        imageIdentity: "sha256:review-image",
        latex: "x^2",
        normalizedHash: "fnv1a32-12345678",
        source: "recognition",
      },
    ],
    createdAt: "2026-08-28T00:00:00.000Z",
    imageIdentity: "sha256:review-image",
    resultId: result.id,
    revision: 3,
    reviews: [],
    runs: [],
    schemaVersion: 1,
    selectedCandidateId: "candidate-1",
    status: "provisional",
    updatedAt: "2026-08-28T00:00:00.000Z",
  };
  const saved: StoredFormulaDecisionResult = {
    formulaCase: {
      ...formulaCase,
      revision: 4,
      status: "needs-human",
    },
    result: { ...result, latex: "x^2" },
  };
  const pending = createDeferred<StoredFormulaDecisionResult>();
  let calls = 0;
  let providerSignal: AbortSignal | undefined;
  const coordinator = new FormulaLatexCoordinator(
    {
      list: async () => [],
      listIndexedAttachmentKeys: async () => [],
      readFormulaCase: async () => formulaCase,
      readFormulaLatexState: async () => undefined,
      readFormulaRecognitionInput: async () => undefined,
      updateFormulaLatex: async () => undefined,
    },
    {
      platform: emptyPlatform(),
      providerWorkflow: {
        getReviewRequestIdentity: (profileID) =>
          JSON.stringify([
            profileID,
            "openai-compatible",
            "review-model",
            "review-v1",
          ]),
        recognizeInput: async () =>
          assert.fail("model review must not use recognition"),
        review: async (_item, request) => {
          calls++;
          providerSignal = request.signal;
          if (calls === 1) return pending.promise;
          return await new Promise<StoredFormulaDecisionResult>(
            (_resolve, reject) => {
              const abort = () =>
                reject(new DOMException("Request aborted", "AbortError"));
              if (request.signal?.aborted) abort();
              else
                request.signal?.addEventListener("abort", abort, {
                  once: true,
                });
            },
          );
        },
      },
    },
  );
  const firstController = new AbortController();
  const secondController = new AbortController();
  const request = {
    candidateID: "candidate-1",
    expectedImageIdentity: formulaCase.imageIdentity,
    expectedRevision: formulaCase.revision,
    profileID: "review-profile",
    resultID: result.id,
  };

  const firstWindow = coordinator.review(item, {
    ...request,
    signal: firstController.signal,
  });
  const secondWindow = coordinator.review(item, {
    ...request,
    signal: secondController.signal,
  });
  await waitFor(() => calls === 1);

  firstController.abort();
  await assert.rejects(firstWindow, OperationCancelledError);
  assert.equal(providerSignal?.aborted, false);

  pending.resolve(saved);
  assert.equal(await secondWindow, saved);
  assert.equal(calls, 1, "two open windows share one vendor review request");

  const finalController = new AbortController();
  const finalWaiter = coordinator.review(item, {
    ...request,
    signal: finalController.signal,
  });
  await waitFor(() => calls === 2);
  finalController.abort();
  await assert.rejects(finalWaiter, OperationCancelledError);
  assert.equal(
    providerSignal?.aborted,
    true,
    "the final waiter aborts the vendor call",
  );
  coordinator.dispose();
});

function attachment(libraryID: number, key: string): Zotero.Item {
  return {
    isPDFAttachment: () => true,
    key,
    libraryID,
  } as unknown as Zotero.Item;
}

function formula(id: string, imageNumber: number): StoredFigureResult {
  return {
    comment: id,
    id,
    imageFile: `images/${id}.png`,
    imagePath: `/images/${imageNumber}.png`,
    kind: "formula",
    pageIndex: 0,
    pageLabel: "1",
    rect: [0, 0, 1, 1],
    tag: "Formula 1",
  };
}

function recognitionInput(result: StoredFigureResult): FormulaRecognitionInput {
  return {
    image: Uint8Array.of(Number(result.imagePath.match(/(\d+)\.png$/)?.[1])),
    imageIdentity: `identity:${result.imagePath}`,
    latex: result.latex ?? null,
    result,
  };
}

function emptyPlatform(): FormulaLatexPlatform {
  return {
    getAttachment: async () => false,
    listLibraries: () => [],
    logError: (error) => assert.fail(error.message),
  };
}

function createDeferred<T>(): {
  promise: Promise<T>;
  resolve(value: T): void;
} {
  let resolve!: (value: T) => void;
  const promise = new Promise<T>((done) => {
    resolve = done;
  });
  return { promise, resolve };
}

async function waitFor(condition: () => boolean): Promise<void> {
  for (let attempt = 0; attempt < 100; attempt++) {
    if (condition()) return;
    await new Promise<void>((resolve) => setImmediate(resolve));
  }
  throw new Error("Timed out waiting for formula recognition state");
}
