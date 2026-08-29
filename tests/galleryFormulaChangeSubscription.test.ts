import * as assert from "node:assert/strict";
import test from "node:test";
import type {
  FigureGalleryEntry,
  FigureGalleryFormulaUpdate,
} from "../src/domain/figureGallery";
import { subscribeGalleryFormulaChanges } from "../src/features/gallery/galleryFormulaChangeSubscription";
import type { FigureResultCommitEvent } from "../src/services/results/figureResultStore";

test("projects Review draft, approve, reject, and model commits into an open Gallery", async () => {
  let commit: ((event: FigureResultCommitEvent) => void) | undefined;
  let current = formulaEntry("unrecognized", false, undefined);
  const updates: FigureGalleryFormulaUpdate[] = [];
  const unsubscribe = subscribeGalleryFormulaChanges(
    {
      subscribeCommits: (listener) => {
        commit = listener;
        return () => {
          commit = undefined;
        };
      },
    },
    { loadEntry: async () => current },
    (update) => updates.push(update),
    (error) => assert.fail(error.message),
  );

  for (const state of [
    formulaEntry("provisional", false, "x^2"),
    formulaEntry("approved", true, "x^2"),
    formulaEntry("rejected", false, "x^2"),
    formulaEntry("needs-human", false, "x^{2}"),
  ]) {
    current = state;
    commit?.({ attachmentKey: "ATTACHMENT", libraryID: 1, resultID: "result" });
    await flushMicrotasks();
  }

  assert.deepEqual(
    updates.map(({ formulaHumanApproved, formulaStatus, latex }) => ({
      formulaHumanApproved,
      formulaStatus,
      latex,
    })),
    [
      {
        formulaHumanApproved: false,
        formulaStatus: "provisional",
        latex: "x^2",
      },
      {
        formulaHumanApproved: true,
        formulaStatus: "approved",
        latex: "x^2",
      },
      {
        formulaHumanApproved: false,
        formulaStatus: "rejected",
        latex: "x^2",
      },
      {
        formulaHumanApproved: false,
        formulaStatus: "needs-human",
        latex: "x^{2}",
      },
    ],
  );
  unsubscribe();
});

test("suppresses an older Gallery projection that finishes after a newer commit", async () => {
  let commit: ((event: FigureResultCommitEvent) => void) | undefined;
  const first = deferred<FigureGalleryEntry | undefined>();
  const second = deferred<FigureGalleryEntry | undefined>();
  let reads = 0;
  const updates: FigureGalleryFormulaUpdate[] = [];
  subscribeGalleryFormulaChanges(
    {
      subscribeCommits: (listener) => {
        commit = listener;
        return () => undefined;
      },
    },
    {
      loadEntry: async () => (++reads === 1 ? first.promise : second.promise),
    },
    (update) => updates.push(update),
    (error) => assert.fail(error.message),
  );

  const event = {
    attachmentKey: "ATTACHMENT",
    libraryID: 1,
    resultID: "result",
  };
  commit?.(event);
  commit?.(event);
  second.resolve(formulaEntry("approved", true, "new"));
  await flushMicrotasks();
  first.resolve(formulaEntry("provisional", false, "old"));
  await flushMicrotasks();

  assert.equal(reads, 2);
  assert.deepEqual(updates, [
    {
      entryID: "1:ATTACHMENT:result",
      formulaHumanApproved: true,
      formulaStatus: "approved",
      latex: "new",
    },
  ]);
});

test("projects only storage-maintenance attachment commits into Gallery reloads", () => {
  let commit: ((event: FigureResultCommitEvent) => void) | undefined;
  const attachmentUpdates: Array<{
    attachmentKey: string;
    libraryID: number;
  }> = [];
  subscribeGalleryFormulaChanges(
    {
      subscribeCommits: (listener) => {
        commit = listener;
        return () => undefined;
      },
    },
    { loadEntry: async () => undefined },
    () => assert.fail("attachment commits are not formula updates"),
    (error) => assert.fail(error.message),
    (update) => attachmentUpdates.push(update),
  );

  commit?.({ attachmentKey: "ATTACHMENT", libraryID: 1 });
  commit?.({
    attachmentKey: "ATTACHMENT",
    libraryID: 1,
    origin: "storage-maintenance",
  });

  assert.deepEqual(attachmentUpdates, [
    { attachmentKey: "ATTACHMENT", libraryID: 1 },
  ]);
});

function formulaEntry(
  formulaStatus: NonNullable<FigureGalleryEntry["formulaStatus"]>,
  formulaHumanApproved: boolean,
  latex: string | undefined,
): FigureGalleryEntry {
  return {
    attachmentID: 10,
    attachmentKey: "ATTACHMENT",
    attachmentTitle: "Paper.pdf",
    collectionIDs: [],
    collectionNames: [],
    comment: "(1)",
    documentItemID: 20,
    documentItemKey: "DOCUMENT",
    documentTitle: "Paper",
    formulaHumanApproved,
    formulaStatus,
    id: "1:ATTACHMENT:result",
    imageBytes: 100,
    kind: "formula",
    ...(latex === undefined ? {} : { latex }),
    libraryID: 1,
    pageIndex: 0,
    pageLabel: "1",
    rect: [0, 0, 10, 10],
    resultID: "result",
    tag: "Formula 1",
    year: "2026",
  };
}

function deferred<Value>(): {
  promise: Promise<Value>;
  resolve(value: Value): void;
} {
  let resolve!: (value: Value) => void;
  const promise = new Promise<Value>((done) => {
    resolve = done;
  });
  return { promise, resolve };
}

async function flushMicrotasks(): Promise<void> {
  await Promise.resolve();
  await Promise.resolve();
}
