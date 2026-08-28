import * as assert from "node:assert/strict";
import test from "node:test";
import type { FormulaCase } from "../src/domain/formulaCases";
import type { FormulaReviewUpdateEvent } from "../src/domain/formulaReview";
import type { FormulaReviewPlatform } from "../src/platform/zotero/formulaReview";
import {
  FormulaReviewIndex,
  type FormulaReviewStore,
} from "../src/services/formula/formulaReviewIndex";
import type { StoredFigureResult } from "../src/services/results/figureResultStore";

test("loads each attachment's formula cases from one atomic store snapshot", async () => {
  let bulkReads = 0;
  let individualReads = 0;
  const formulaCase: FormulaCase = {
    candidates: [
      {
        createdAt: "2026-08-27T00:00:00.000Z",
        id: "candidate-1",
        imageIdentity: "sha256:image",
        latex: "x^2",
        normalizedHash: "fnv1a32-00000000",
        source: "recognition",
      },
    ],
    createdAt: "2026-08-27T00:00:00.000Z",
    imageIdentity: "sha256:image",
    resultId: "result-1",
    revision: 1,
    reviews: [],
    runs: [],
    schemaVersion: 1,
    selectedCandidateId: "candidate-1",
    status: "provisional",
    updatedAt: "2026-08-27T00:00:00.000Z",
  };
  const result: StoredFigureResult = {
    comment: "Manually edited note",
    detectedComment: "(D1)",
    id: "result-1",
    imageFile: "images/result-1.png",
    imagePath: "C:\\results\\images\\result-1.png",
    kind: "formula",
    pageIndex: 1,
    pageLabel: "2",
    rect: [10, 20, 30, 40],
    tag: "Formula 1",
  };
  const attachment = {
    getDisplayTitle: () => "Attachment",
    id: 10,
    isPDFAttachment: () => true,
    key: "ATTACHMENT",
    libraryID: 1,
    topLevelItem: {
      getCreators: () => [
        {
          creatorTypeID: 1,
          fieldMode: 0,
          firstName: "Ada",
          lastName: "Lovelace",
        },
      ],
      getDisplayTitle: () => "Paper title",
      getField: () => "2026-08-27",
      key: "DOCUMENT",
    },
  } as unknown as Zotero.Item;
  const store = {
    list: async () => {
      throw new Error("legacy list path must not be used");
    },
    listFormulaCases: async () => {
      bulkReads++;
      return [{ formulaCase, result }];
    },
    listIndexedAttachmentKeys: async () => [attachment.key],
    readFormulaCase: async () => {
      individualReads++;
      return formulaCase;
    },
  } as unknown as FormulaReviewStore;
  let copiedImage: Uint8Array | undefined;
  const platform = {
    copyImage: (image: Uint8Array) => {
      copiedImage = image;
    },
    getAttachment: async () => attachment,
    listLibraries: () => [{ id: 1, name: "My Library" }],
    logError: (error: Error) => {
      throw error;
    },
    readFile: async (path: string) => {
      assert.equal(path, result.imagePath);
      return Uint8Array.of(1, 2, 3);
    },
  } as unknown as FormulaReviewPlatform;

  const index = new FormulaReviewIndex(store, platform);
  const snapshot = await index.loadQueue();

  assert.equal(bulkReads, 1);
  assert.equal(individualReads, 0);
  assert.equal(snapshot.entries.length, 1);
  assert.equal(snapshot.snapshotGeneration, 1);
  assert.equal(snapshot.entries[0].sourceGeneration, 1);
  assert.deepEqual(snapshot.tombstones, []);
  assert.equal(snapshot.entries[0].attachmentTitle, "Attachment");
  assert.equal(snapshot.entries[0].documentItemKey, "DOCUMENT");
  assert.equal(snapshot.entries[0].documentTitle, "Paper title");
  assert.deepEqual(snapshot.entries[0].documentCreators, ["Ada Lovelace"]);
  assert.equal(snapshot.entries[0].documentYear, "2026");
  assert.equal(snapshot.entries[0].paperReference, "(D1)");
  assert.equal(snapshot.entries[0].comment, "Manually edited note");
  assert.equal(snapshot.entries[0].candidates[0].latex, "x^2");
  await index.copyImage(snapshot.entries[0].id);
  assert.deepEqual(copiedImage, Uint8Array.of(1, 2, 3));
});

test("broadcasts formulae recognized outside the open review page", async () => {
  const createdAt = "2026-08-27T00:00:00.000Z";
  const result: StoredFigureResult = {
    comment: "(1)",
    id: "external-result",
    imageFile: "images/external-result.png",
    imagePath: "C:\\results\\images\\external-result.png",
    kind: "formula",
    pageIndex: 0,
    pageLabel: "1",
    rect: [0, 0, 10, 10],
    tag: "Formula 1",
  };
  const unrecognized: FormulaCase = {
    candidates: [],
    createdAt,
    imageIdentity: "sha256:external",
    resultId: result.id,
    revision: 0,
    reviews: [],
    runs: [],
    schemaVersion: 1,
    status: "unrecognized",
    updatedAt: createdAt,
  };
  const candidate = {
    createdAt,
    id: "external-candidate",
    imageIdentity: unrecognized.imageIdentity,
    latex: "E=mc^2",
    normalizedHash: "fnv1a32-12345678",
    source: "recognition" as const,
  };
  const recognized: FormulaCase = {
    ...unrecognized,
    candidates: [candidate],
    revision: 1,
    selectedCandidateId: candidate.id,
    status: "provisional",
  };
  let currentCase = unrecognized;
  const attachment = {
    getDisplayTitle: () => "Paper.pdf",
    id: 10,
    isPDFAttachment: () => true,
    key: "ATTACHMENT",
    libraryID: 1,
    topLevelItem: {
      getDisplayTitle: () => "Paper title",
      key: "DOCUMENT",
    },
  } as unknown as Zotero.Item;
  const store = {
    listFormulaCases: async () => [{ formulaCase: currentCase, result }],
    listIndexedAttachmentKeys: async () => [attachment.key],
  } as unknown as FormulaReviewStore;
  const platform = {
    getAttachment: async () => attachment,
    listLibraries: () => [{ id: 1, name: "My Library" }],
    logError: (error: Error) => {
      throw error;
    },
  } as unknown as FormulaReviewPlatform;
  const index = new FormulaReviewIndex(store, platform);
  await index.loadQueue();
  const received: FormulaReviewUpdateEvent[] = [];
  const unsubscribe = index.subscribeUpdates((event) => received.push(event));

  currentCase = recognized;
  const refreshed = await index.refreshEntry(1, attachment.key, result.id);

  unsubscribe();
  assert.equal(refreshed?.status, "provisional");
  assert.equal(refreshed?.candidates[0]?.latex, "E=mc^2");
  assert.deepEqual(
    received.map(({ entryID }) => entryID),
    ["1:ATTACHMENT:external-result"],
  );
});

test("projects model review history and saves a manual edit as an unapproved candidate", async () => {
  const createdAt = "2026-08-27T00:00:00.000Z";
  const formulaCase: FormulaCase = {
    candidates: [
      {
        createdAt,
        id: "candidate-1",
        imageIdentity: "sha256:image",
        latex: "x^2",
        normalizedHash: "fnv1a32-00000000",
        runId: "run-recognition",
        source: "recognition",
      },
    ],
    createdAt,
    imageIdentity: "sha256:image",
    resultId: "result-1",
    revision: 1,
    reviews: [
      {
        candidateId: "candidate-1",
        createdAt,
        decision: "revise",
        id: "review-1",
        kind: "model",
        reason: "Use an explicit exponent",
        runId: "run-review",
      },
    ],
    runs: [
      {
        adapterId: "openai-compatible",
        completedAt: createdAt,
        id: "run-recognition",
        model: "vision-a",
        profileId: "profile-a",
        promptVersion: "recognize-v1",
        role: "recognition",
        startedAt: createdAt,
      },
      {
        adapterId: "anthropic",
        completedAt: createdAt,
        id: "run-review",
        model: "review-b",
        profileId: "profile-b",
        promptVersion: "review-v1",
        role: "review",
        startedAt: createdAt,
      },
    ],
    schemaVersion: 1,
    selectedCandidateId: "candidate-1",
    status: "needs-human",
    updatedAt: createdAt,
  };
  const result: StoredFigureResult = {
    comment: "(1)",
    id: "result-1",
    imageFile: "images/result-1.png",
    imagePath: "C:\\results\\images\\result-1.png",
    kind: "formula",
    pageIndex: 0,
    pageLabel: "1",
    rect: [0, 0, 10, 10],
    tag: "Formula 1",
  };
  const attachment = {
    getDisplayTitle: () => "Attachment",
    id: 10,
    isPDFAttachment: () => true,
    key: "ATTACHMENT",
    libraryID: 1,
    topLevelItem: { getDisplayTitle: () => "Paper title", key: "DOCUMENT" },
  } as unknown as Zotero.Item;
  const appendInputs: Parameters<
    FormulaReviewStore["appendFormulaCandidate"]
  >[2][] = [];
  let persistedCase = formulaCase;
  const store = {
    appendFormulaCandidate: async (
      _item: Zotero.Item,
      _resultID: string,
      input: Parameters<FormulaReviewStore["appendFormulaCandidate"]>[2],
    ) => {
      appendInputs.push(input);
      const candidate = {
        createdAt,
        id: "candidate-human",
        imageIdentity: formulaCase.imageIdentity,
        latex: input.latex,
        normalizedHash: "fnv1a32-11111111",
        source: "human-edit" as const,
        supersedesCandidateId: "candidate-1",
      };
      persistedCase = {
        ...formulaCase,
        candidates: [...formulaCase.candidates, candidate],
        revision: 2,
        selectedCandidateId: candidate.id,
        status: "provisional" as const,
      };
      return {
        candidate,
        formulaCase: persistedCase,
        result,
      };
    },
    listFormulaCases: async () => [{ formulaCase: persistedCase, result }],
    listIndexedAttachmentKeys: async () => [attachment.key],
    readFormulaCase: async () => persistedCase,
  } as unknown as FormulaReviewStore;
  let copiedText = "";
  const platform = {
    copyText: (text: string) => {
      copiedText = text;
    },
    getAttachment: async () => attachment,
    listLibraries: () => [{ id: 1, name: "My Library" }],
    logError: (error: Error) => {
      throw error;
    },
  } as unknown as FormulaReviewPlatform;
  const index = new FormulaReviewIndex(store, platform);
  const [entry] = (await index.loadQueue()).entries;

  await index.copyCandidate(entry.id, "candidate-1", "x^2 + y^2");
  assert.equal(copiedText, "x^2 + y^2");

  assert.equal(entry.candidates[0].model, "vision-a");
  assert.equal(entry.reviews[0].model, "review-b");
  assert.equal(entry.reviews[0].reason, "Use an explicit exponent");
  const noOp = await index.saveDraft({
    candidateID: "candidate-1",
    entryID: entry.id,
    expectedImageIdentity: entry.imageIdentity,
    expectedRevision: entry.revision,
    latex: "  x^2  ",
  });
  assert.equal(noOp.revision, 1);
  assert.equal(appendInputs.length, 0);

  const updated = await index.saveDraft({
    candidateID: "candidate-1",
    entryID: entry.id,
    expectedImageIdentity: entry.imageIdentity,
    expectedRevision: entry.revision,
    latex: "x^{2} + y^{2}",
  });
  assert.equal(appendInputs[0].source, "human-edit");
  assert.equal(appendInputs[0].supersedesCandidateId, "candidate-1");
  assert.equal(updated.selectedCandidateID, "candidate-human");
  assert.equal(updated.status, "provisional");
  assert.equal(updated.reviews.length, 1);
});

test("loads a virtual unrecognized case and allows its first recognition", async () => {
  const createdAt = "2026-08-27T00:00:00.000Z";
  const virtualCase: FormulaCase = {
    candidates: [],
    createdAt,
    imageIdentity: "sha256:unrecognized-image",
    resultId: "result-unrecognized",
    revision: 0,
    reviews: [],
    runs: [],
    schemaVersion: 1,
    status: "unrecognized",
    updatedAt: createdAt,
  };
  const result: StoredFigureResult = {
    comment: "(2)",
    id: virtualCase.resultId,
    imageFile: "images/result-unrecognized.png",
    imagePath: "C:\\results\\images\\result-unrecognized.png",
    kind: "formula",
    pageIndex: 0,
    pageLabel: "1",
    rect: [0, 0, 10, 10],
    tag: "Formula 2",
  };
  const attachment = {
    getDisplayTitle: () => "Attachment",
    id: 11,
    isPDFAttachment: () => true,
    key: "ATTACHMENT",
    libraryID: 1,
    topLevelItem: undefined,
  } as unknown as Zotero.Item;
  const recognizeOptions: Array<{
    expectedRevision?: number;
    profileID?: string;
  }> = [];
  const recognizedCandidate = {
    createdAt,
    id: "candidate-first",
    imageIdentity: virtualCase.imageIdentity,
    latex: "x+y",
    normalizedHash: "fnv1a32-22222222",
    source: "recognition" as const,
  };
  const recognizedCase: FormulaCase = {
    ...virtualCase,
    candidates: [recognizedCandidate],
    revision: 1,
    selectedCandidateId: recognizedCandidate.id,
    status: "provisional",
  };
  let persistedCase = virtualCase;
  const store = {
    listFormulaCases: async () => [{ formulaCase: persistedCase, result }],
    listIndexedAttachmentKeys: async () => [attachment.key],
    readFormulaCase: async () => undefined,
    readFormulaRecognitionInput: async () => ({
      image: Uint8Array.of(1, 2, 3),
      imageIdentity: virtualCase.imageIdentity,
      latex: null,
      result,
    }),
  } as unknown as FormulaReviewStore;
  const platform = {
    getAttachment: async () => attachment,
    listLibraries: () => [{ id: 1, name: "My Library" }],
    logError: (error: Error) => {
      throw error;
    },
  } as unknown as FormulaReviewPlatform;
  const workflow = {
    recognize: async (
      _item: Zotero.Item,
      _resultID: string,
      options: { expectedRevision?: number; profileID?: string },
    ) => {
      recognizeOptions.push(options);
      persistedCase = recognizedCase;
      return {
        candidate: recognizedCandidate,
        formulaCase: recognizedCase,
        result: { ...result, latex: recognizedCandidate.latex },
      };
    },
    review: async () => {
      throw new Error("review should not run");
    },
  } as unknown as ConstructorParameters<typeof FormulaReviewIndex>[2];
  const index = new FormulaReviewIndex(store, platform, workflow);
  const [entry] = (await index.loadQueue()).entries;

  assert.equal(entry.documentItemKey, attachment.key);
  assert.equal(entry.documentTitle, "Attachment");
  assert.equal(entry.status, "unrecognized");
  assert.equal(entry.revision, 0);
  assert.deepEqual(entry.candidates, []);

  const updated = await index.requestIndependentRecognition({
    entryID: entry.id,
    expectedImageIdentity: entry.imageIdentity,
    expectedRevision: entry.revision,
    profileID: "profile-vision",
  });

  assert.deepEqual(recognizeOptions, [{ profileID: "profile-vision" }]);
  assert.equal(updated.status, "provisional");
  assert.equal(updated.selectedCandidateID, recognizedCandidate.id);
  assert.equal(updated.candidates[0].latex, "x+y");
});

test("rereads persisted state instead of promoting a stale action response", async () => {
  const harness = createMutableIndexHarness();
  const initial = harness.records(1, "provisional")[0];
  const staleAction = harness.records(2, "provisional")[0];
  const newerExternal = harness.records(3, "approved");
  harness.store.readFormulaCase = async () => initial.formulaCase;
  harness.store.appendFormulaCandidate = async () => {
    harness.load = async () => newerExternal;
    return {
      candidate: staleAction.formulaCase.candidates[0],
      formulaCase: staleAction.formulaCase,
      result: staleAction.result,
    };
  };
  const index = new FormulaReviewIndex(harness.store, harness.platform);
  const entry = (await index.loadQueue()).entries[0];

  const updated = await index.saveDraft({
    candidateID: entry.candidates[0].id,
    entryID: entry.id,
    expectedImageIdentity: entry.imageIdentity,
    expectedRevision: entry.revision,
    latex: "x^2",
  });

  assert.equal(updated.revision, 3);
  assert.equal(updated.status, "approved");
  assert.equal(updated.selectedCandidateID, "candidate-3");
});

test("coalesces an owned store commit into one authoritative action refresh", async () => {
  const harness = createMutableIndexHarness();
  const initial = harness.records(1, "provisional")[0];
  const committed = harness.records(2, "provisional")[0];
  let current = initial;
  let listReads = 0;
  let commitListener:
    | ((event: {
        attachmentKey: string;
        libraryID: number;
        resultID?: string;
      }) => void)
    | undefined;
  harness.load = async () => {
    listReads++;
    return [current];
  };
  harness.store.readFormulaCase = async () => current.formulaCase;
  harness.store.subscribeCommits = (listener) => {
    commitListener = listener;
    return () => {
      commitListener = undefined;
    };
  };
  harness.store.appendFormulaCandidate = async () => {
    current = committed;
    commitListener?.({
      attachmentKey: harness.attachment.key,
      libraryID: harness.attachment.libraryID,
      resultID: harness.result.id,
    });
    return {
      candidate: committed.formulaCase.candidates[0],
      formulaCase: committed.formulaCase,
      result: committed.result,
    };
  };
  const index = new FormulaReviewIndex(harness.store, harness.platform);
  const entry = (await index.loadQueue()).entries[0];
  const updates: FormulaReviewUpdateEvent[] = [];
  index.subscribeUpdates((event) => updates.push(event));

  const saved = await index.saveDraft({
    candidateID: entry.candidates[0].id,
    entryID: entry.id,
    expectedImageIdentity: entry.imageIdentity,
    expectedRevision: entry.revision,
    latex: "x^2",
  });
  await new Promise<void>((resolve) => setImmediate(resolve));

  assert.equal(saved.revision, 2);
  assert.equal(listReads, 2, "the commit bus did not launch a competing read");
  assert.equal(updates.length, 1);
  assert.equal(updates[0].generation, 2);
});

test("keeps a newer external update when an older full load completes last", async () => {
  const harness = createMutableIndexHarness();
  const index = new FormulaReviewIndex(harness.store, harness.platform);
  await index.loadQueue();

  const oldLoad = deferred<ReturnType<typeof harness.records>>();
  let reads = 0;
  harness.load = async () => {
    reads++;
    if (reads === 1) return oldLoad.promise;
    return harness.records(2, "approved");
  };
  const pendingSnapshot = index.loadQueue();
  await Promise.resolve();
  const refreshed = await index.refreshEntry(
    1,
    harness.attachment.key,
    harness.result.id,
  );
  oldLoad.resolve(harness.records(1, "provisional"));
  const snapshot = await pendingSnapshot;

  assert.equal(refreshed?.status, "approved");
  assert.equal(snapshot.entries[0].status, "approved");
  assert.equal(snapshot.entries[0].sourceGeneration, 3);
});

test(
  "resolves an equal-generation conflict through a newer targeted read",
  { timeout: 2_000 },
  async () => {
    const harness = createMutableIndexHarness();
    const index = new FormulaReviewIndex(harness.store, harness.platform);
    const current = (await index.loadQueue()).entries[0];
    harness.load = async () => harness.records(2, "approved");
    const targeted = deferred<FormulaReviewUpdateEvent>();
    index.subscribeUpdates((event) => {
      if (
        event.generation > current.sourceGeneration &&
        event.kind === "upsert"
      ) {
        targeted.resolve(event);
      }
    });
    const internals = index as unknown as {
      applyUpdate(event: FormulaReviewUpdateEvent): boolean;
    };

    const applied = internals.applyUpdate({
      entry: {
        ...current,
        revision: current.revision + 99,
        updatedAt: "2026-08-27T00:00:59.000Z",
      },
      entryID: current.id,
      generation: current.sourceGeneration,
      kind: "upsert",
    });

    assert.equal(applied, false);
    const reread = await targeted.promise;
    assert.equal(reread.generation, 2);
    assert.equal(reread.kind, "upsert");
    if (reread.kind !== "upsert") throw new Error("Expected an upsert");
    assert.equal(reread.entry.revision, 2);
    assert.equal(reread.entry.status, "approved");
  },
);

test("does not convert attachment read failures into deletion tombstones", async () => {
  const harness = createMutableIndexHarness();
  const index = new FormulaReviewIndex(harness.store, harness.platform);
  const first = await index.loadQueue();
  const entryID = first.entries[0].id;

  harness.load = async () => {
    throw new Error("simulated sharing violation");
  };
  await assert.rejects(
    index.refreshAttachment(1, harness.attachment.key),
    (error: unknown) =>
      error instanceof Error &&
      error.message === "simulated sharing violation" &&
      (error as { sourceGeneration?: number }).sourceGeneration === 2,
  );
  const retained = await index.loadQueue();
  assert.equal(retained.entries[0].id, entryID);
  assert.deepEqual(retained.tombstones, []);

  harness.load = async () => [];
  const events: FormulaReviewUpdateEvent[] = [];
  index.subscribeUpdates((event) => events.push(event));
  await index.refreshAttachment(1, harness.attachment.key);
  const deleted = events.at(-1);
  assert.equal(deleted?.entryID, entryID);
  assert.equal(deleted?.kind, "delete");
  assert.equal(deleted?.generation, 4);
});

function createMutableIndexHarness(): {
  attachment: Zotero.Item;
  load: () => Promise<
    Array<{ formulaCase: FormulaCase; result: StoredFigureResult }>
  >;
  platform: FormulaReviewPlatform;
  records(
    revision?: number,
    status?: FormulaCase["status"],
  ): Array<{ formulaCase: FormulaCase; result: StoredFigureResult }>;
  result: StoredFigureResult;
  store: FormulaReviewStore;
} {
  const result: StoredFigureResult = {
    comment: "(1)",
    id: "race-result",
    imageFile: "images/race-result.png",
    imagePath: "C:\\results\\images\\race-result.png",
    kind: "formula",
    pageIndex: 0,
    pageLabel: "1",
    rect: [0, 0, 10, 10],
    tag: "Formula 1",
  };
  const attachment = {
    getDisplayTitle: () => "Paper.pdf",
    id: 12,
    isPDFAttachment: () => true,
    key: "ATTACHMENT",
    libraryID: 1,
    topLevelItem: undefined,
  } as unknown as Zotero.Item;
  const records = (
    revision = 1,
    status: FormulaCase["status"] = "provisional",
  ) => {
    const candidate = {
      createdAt: `2026-08-27T00:00:0${revision}.000Z`,
      id: `candidate-${revision}`,
      imageIdentity: "sha256:race",
      latex: `x^${revision}`,
      normalizedHash: "fnv1a32-12345678",
      source: "recognition" as const,
    };
    const formulaCase: FormulaCase = {
      candidates: [candidate],
      createdAt: "2026-08-27T00:00:00.000Z",
      imageIdentity: candidate.imageIdentity,
      resultId: result.id,
      revision,
      reviews: [],
      runs: [],
      schemaVersion: 1,
      selectedCandidateId: candidate.id,
      status,
      updatedAt: candidate.createdAt,
    };
    return [{ formulaCase, result }];
  };
  const harness = {
    attachment,
    load: async () => records(),
    platform: {
      getAttachment: async () => attachment,
      listLibraries: () => [{ id: 1, name: "My Library" }],
      logError: () => undefined,
    } as unknown as FormulaReviewPlatform,
    records,
    result,
    store: undefined as unknown as FormulaReviewStore,
  };
  harness.store = {
    listFormulaCases: async () => harness.load(),
    listIndexedAttachmentKeys: async () => [attachment.key],
  } as unknown as FormulaReviewStore;
  return harness;
}

function deferred<Value>(): {
  promise: Promise<Value>;
  resolve(value: Value): void;
} {
  let resolve!: (value: Value) => void;
  const promise = new Promise<Value>((resolvePromise) => {
    resolve = resolvePromise;
  });
  return { promise, resolve };
}
