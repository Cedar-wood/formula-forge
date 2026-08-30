import * as assert from "node:assert/strict";
import test from "node:test";
import {
  createFigureResultRecord,
  type FigureResultRecord,
} from "../src/domain/figureResults";
import { getFormulaLatexHash } from "../src/domain/formulaCases";
import type { AnnotationCandidate } from "../src/domain/layout";
import {
  FIGURE_RESULT_RECYCLE_RETENTION_MS,
  FigureResultMaintenanceService,
} from "../src/services/results/figureResultMaintenanceService";
import { acquireFigureResultAttachmentOperationLease } from "../src/services/results/figureResultAttachmentLocks";
import {
  createFigureResultImageCacheEntry,
  createFigureResultManifest,
  serializeFigureResultManifest,
  type FigureResultImageCache,
  type FigureResultTranslationCache,
} from "../src/services/results/figureResultManifestCodec";

const NOW = Date.parse("2026-08-27T12:00:00.000Z");
const DAY = 24 * 60 * 60 * 1_000;

test("inspects document storage, preserves trashed attachments, and diagnoses unsafe cleanup cases", async () => {
  const harness = installMaintenanceHarness();
  const figure = makeResult(makeCandidate());
  const formula = makeResult(
    makeCandidate({
      comment: "(D1)",
      rect: [20, 2, 30, 12],
      tag: "Formula 1",
    }),
  );
  try {
    harness.addAttachment(4, "ATTACHMENT", "DOC", true);
    seedAttachment(harness, 4, "ATTACHMENT", [figure, formula]);
    harness.writeBytes(resultPath(4, "ATTACHMENT", figure.id), [1, 2, 3]);
    harness.writeBytes(
      "/data/formula-forge/results/4/ATTACHMENT/images/orphan.png",
      [9, 8],
    );
    harness.writeText(
      `/data/formula-forge/results/4/ATTACHMENT/formula-cases/${formula.id}.json`,
      JSON.stringify(makeApprovedCase(formula.id)),
    );
    harness.writeBytes(
      "/data/formula-forge/results/4/ATTACHMENT/images/recent.png.part-write",
      [7],
      NOW - 2 * DAY,
    );
    harness.writeText(
      "/data/formula-forge/results/4/ATTACHMENT/vendor-response.json",
      "secret-like unknown data",
    );

    const inventory = await new FigureResultMaintenanceService({
      now: () => NOW,
    }).inspect();

    assert.equal(inventory.libraryCount, 1);
    assert.equal(inventory.documentCount, 1);
    assert.equal(inventory.attachmentCount, 1);
    assert.equal(inventory.resultCount, 2);
    assert.equal(inventory.formulaCaseCount, 1);
    assert.equal(inventory.libraries[0].documents[0].documentItemKey, "DOC");
    assert.equal(
      inventory.libraries[0].documents[0].attachments[0].approvedFormulaCount,
      1,
    );
    assert.deepEqual(inventory.candidates.map(({ kind }) => kind).sort(), [
      "stale-temporary",
      "unreferenced-image",
    ]);
    assert.equal(
      inventory.candidates.some(({ kind }) => kind === "orphaned-attachment"),
      false,
      "a deleted Zotero item remains an owner while it is in the trash",
    );
    assert.ok(
      inventory.diagnostics.some(
        ({ kind, relativePath }) =>
          kind === "missing-image" &&
          relativePath.endsWith(`${formula.id}.png`),
      ),
    );
    assert.ok(
      inventory.diagnostics.some(
        ({ kind, relativePath }) =>
          kind === "unknown-file" &&
          relativePath.endsWith("vendor-response.json"),
      ),
    );
  } finally {
    harness.restore();
  }
});

test("revalidates scan evidence, quarantines into schema v1, and never overwrites on restore", async () => {
  const harness = installMaintenanceHarness();
  const figure = makeResult(makeCandidate());
  const orphanPath =
    "/data/formula-forge/results/4/ATTACHMENT/images/orphan.png";
  const service = new FigureResultMaintenanceService({
    createOperationID: () => "operation-one",
    now: () => NOW,
  });
  try {
    harness.addAttachment(4, "ATTACHMENT", "DOC");
    seedAttachment(harness, 4, "ATTACHMENT", [figure]);
    harness.writeBytes(resultPath(4, "ATTACHMENT", figure.id), [1]);
    harness.writeBytes(orphanPath, [2]);

    const first = await service.inspect();
    const candidate = first.candidates.find(
      ({ kind }) => kind === "unreferenced-image",
    );
    assert.ok(candidate);
    harness.writeBytes(orphanPath, [3, 4]);
    const stale = await service.quarantine(first.scanToken, [candidate.id]);
    assert.equal(stale.quarantined, 0);
    assert.equal(stale.failed.length, 1);
    assert.equal(harness.exists(orphanPath), true);

    const current = await service.inspect();
    const currentCandidate = current.candidates.find(
      ({ kind }) => kind === "unreferenced-image",
    );
    assert.ok(currentCandidate);
    const moved = await service.quarantine(current.scanToken, [
      currentCandidate.id,
    ]);
    assert.equal(moved.quarantined, 1);
    assert.equal(moved.bytes, 2);
    assert.equal(harness.exists(orphanPath), false);
    const payloadPath =
      "/data/formula-forge/recycle/operation-one/payload/results/4/ATTACHMENT/images/orphan.png";
    assert.equal(harness.exists(payloadPath), true);
    const operation = JSON.parse(
      harness.readText(
        "/data/formula-forge/recycle/operation-one/operation.json",
      )!,
    ) as {
      expiresAt: string;
      schemaVersion: number;
    };
    assert.equal(operation.schemaVersion, 1);
    assert.equal(
      Date.parse(operation.expiresAt),
      NOW + FIGURE_RESULT_RECYCLE_RETENTION_MS,
    );

    harness.writeBytes(orphanPath, [99]);
    const conflicted = await service.restore("operation-one");
    assert.equal(conflicted.restored, 0);
    assert.deepEqual(conflicted.conflicts, [
      {
        reason: "destination-exists",
        relativePath: currentCandidate.relativePath,
      },
    ]);
    assert.deepEqual(harness.readBytes(orphanPath), [99]);
    assert.equal(harness.exists(payloadPath), true);

    harness.delete(orphanPath);
    const restored = await service.restore("operation-one");
    assert.equal(restored.restored, 1);
    assert.equal(restored.complete, true);
    assert.deepEqual(harness.readBytes(orphanPath), [3, 4]);
    assert.equal(
      harness.exists("/data/formula-forge/recycle/operation-one"),
      false,
    );
  } finally {
    harness.restore();
  }
});

test("rewrites a partially restored operation with only recoverable payload entries", async () => {
  const harness = installMaintenanceHarness();
  const figure = makeResult(makeCandidate());
  const firstPath =
    "/data/formula-forge/results/4/ATTACHMENT/images/orphan-one.png";
  const secondPath =
    "/data/formula-forge/results/4/ATTACHMENT/images/orphan-two.png";
  const service = new FigureResultMaintenanceService({
    createOperationID: () => "operation-partial",
    now: () => NOW,
  });
  try {
    harness.addAttachment(4, "ATTACHMENT", "DOC");
    seedAttachment(harness, 4, "ATTACHMENT", [figure]);
    harness.writeBytes(resultPath(4, "ATTACHMENT", figure.id), [1]);
    harness.writeBytes(firstPath, [2, 2]);
    harness.writeBytes(secondPath, [3, 3, 3]);

    const inventory = await service.inspect();
    const candidates = inventory.candidates.filter(
      ({ kind }) => kind === "unreferenced-image",
    );
    assert.equal(candidates.length, 2);
    const quarantined = await service.quarantine(
      inventory.scanToken,
      candidates.map(({ id }) => id),
    );
    assert.equal(quarantined.quarantined, 2);

    harness.writeBytes(secondPath, [99]);
    const partial = await service.restore("operation-partial");
    assert.equal(partial.restored, 1);
    assert.equal(partial.complete, false);
    assert.deepEqual(partial.conflicts, [
      {
        reason: "destination-exists",
        relativePath: "results/4/ATTACHMENT/images/orphan-two.png",
      },
    ]);
    assert.deepEqual(harness.readBytes(firstPath), [2, 2]);
    assert.deepEqual(harness.readBytes(secondPath), [99]);

    const operationPath =
      "/data/formula-forge/recycle/operation-partial/operation.json";
    const operation = JSON.parse(harness.readText(operationPath)!) as {
      entries: Array<{ bytes: number; relativePath: string }>;
    };
    assert.equal(operation.entries.length, 1);
    assert.equal(operation.entries[0].bytes, 3);
    assert.equal(
      operation.entries[0].relativePath,
      "results/4/ATTACHMENT/images/orphan-two.png",
    );
    const afterPartial = await service.inspect();
    assert.equal(afterPartial.recycleBin.operations[0].bytes, 3);
    assert.equal(
      afterPartial.recycleBin.operations[0].recoverableEntryCount,
      1,
    );

    harness.delete(secondPath);
    const completed = await service.restore("operation-partial");
    assert.equal(completed.restored, 1);
    assert.equal(completed.complete, true);
    assert.deepEqual(harness.readBytes(secondPath), [3, 3, 3]);
    assert.equal(
      harness.exists("/data/formula-forge/recycle/operation-partial"),
      false,
    );
  } finally {
    harness.restore();
  }
});

test("quarantines whole attachments, reports approvals, and purges only expired valid operations", async () => {
  const harness = installMaintenanceHarness();
  const formula = makeResult(
    makeCandidate({ comment: "(1)", tag: "Formula 1" }),
  );
  const service = new FigureResultMaintenanceService({
    createOperationID: () => "operation-two",
    now: () => NOW,
  });
  try {
    harness.addAttachment(4, "ATTACHMENT", "DOC");
    seedAttachment(harness, 4, "ATTACHMENT", [formula]);
    harness.writeBytes(resultPath(4, "ATTACHMENT", formula.id), [4, 2]);
    harness.writeText(
      `/data/formula-forge/results/4/ATTACHMENT/formula-cases/${formula.id}.json`,
      JSON.stringify(makeApprovedCase(formula.id)),
    );
    harness.writeText(
      "/data/formula-forge/results/4/BROKEN/manifest.json",
      "{not-json",
    );
    harness.writeText(
      "/data/formula-forge/recycle/future-operation/operation.json",
      JSON.stringify({
        createdAt: new Date(NOW - DAY).toISOString(),
        entries: [],
        expiresAt: new Date(NOW - 1).toISOString(),
        operationID: "future-operation",
        schemaVersion: 99,
      }),
    );

    const before = await service.inspect();
    assert.equal(
      before.candidates.some(
        ({ attachmentKey, kind }) =>
          attachmentKey === "BROKEN" && kind === "orphaned-attachment",
      ),
      false,
      "corrupt manifests are diagnostic-only",
    );
    assert.ok(
      before.diagnostics.some(
        ({ attachmentKey, kind }) =>
          attachmentKey === "BROKEN" && kind === "corrupt-manifest",
      ),
    );

    const quarantined = await service.quarantineAttachments([
      { attachmentKey: "ATTACHMENT", libraryID: 4 },
    ]);
    assert.equal(quarantined.quarantined, 1);
    assert.equal(quarantined.approvedFormulaCount, 1);
    assert.equal(
      harness.exists("/data/formula-forge/results/4/ATTACHMENT"),
      false,
    );

    const early = await service.purgeExpired(
      NOW + FIGURE_RESULT_RECYCLE_RETENTION_MS - 1,
    );
    assert.equal(early.purged, 0);
    assert.equal(
      harness.exists("/data/formula-forge/recycle/operation-two"),
      true,
    );
    const originalRemove = IOUtils.remove.bind(IOUtils);
    let simulatePartialFailure = true;
    IOUtils.remove = async (path, options) => {
      if (simulatePartialFailure && path.endsWith("/operation-two/payload")) {
        simulatePartialFailure = false;
        await originalRemove(path, options);
        throw new Error("simulated partial recycle deletion");
      }
      return originalRemove(path, options);
    };
    const partial = await service.purgeExpired(
      NOW + FIGURE_RESULT_RECYCLE_RETENTION_MS,
    );
    assert.equal(partial.purged, 0);
    assert.equal(
      harness.exists(
        "/data/formula-forge/recycle/operation-two/operation.json",
      ),
      true,
      "a valid operation manifest remains available for the next retry",
    );
    IOUtils.remove = originalRemove;

    const expired = await service.purgeExpired(
      NOW + FIGURE_RESULT_RECYCLE_RETENTION_MS,
    );
    assert.equal(expired.purged, 1);
    assert.equal(
      harness.exists("/data/formula-forge/recycle/operation-two"),
      false,
    );
    assert.equal(
      harness.exists("/data/formula-forge/recycle/future-operation"),
      true,
      "unknown recycle schemas are never purged",
    );
  } finally {
    harness.restore();
  }
});

test("binds whole-attachment recycle confirmation to exact state and publishes move and restore events", async () => {
  const harness = installMaintenanceHarness();
  const formula = makeResult(
    makeCandidate({ comment: "(1)", tag: "Formula 1" }),
  );
  const changes: Array<{ attachmentKey: string; libraryID: number }> = [];
  const service = new FigureResultMaintenanceService({
    createOperationID: () => "operation-confirmed",
    now: () => NOW,
    onAttachmentChange: (target) => changes.push(target),
  });
  const target = { attachmentKey: "ATTACHMENT", libraryID: 4 };
  const casePath = `/data/formula-forge/results/4/ATTACHMENT/formula-cases/${formula.id}.json`;
  try {
    harness.addAttachment(4, "ATTACHMENT", "DOC");
    seedAttachment(harness, 4, "ATTACHMENT", [formula]);
    harness.writeBytes(resultPath(4, "ATTACHMENT", formula.id), [4, 2]);
    harness.writeText(casePath, JSON.stringify(makeApprovedCase(formula.id)));

    const preview = await service.previewAttachmentQuarantine(target);
    assert.equal(preview.resultCount, 1);
    assert.equal(preview.approvedFormulaCount, 1);
    assert.ok(preview.bytes > 0);

    harness.writeText(
      casePath,
      JSON.stringify({
        ...(makeApprovedCase(formula.id) as Record<string, unknown>),
        revision: 3,
        updatedAt: new Date(NOW + 1_000).toISOString(),
      }),
    );
    const stale = await service.quarantineAttachments([
      { ...target, expectedStateToken: preview.stateToken },
    ]);
    assert.equal(stale.quarantined, 0);
    assert.equal(stale.failed[0]?.reason, "attachment-state-changed");
    assert.equal(
      harness.exists("/data/formula-forge/results/4/ATTACHMENT"),
      true,
    );
    assert.deepEqual(changes, []);

    const current = await service.previewAttachmentQuarantine(target);
    const moved = await service.quarantineAttachments([
      { ...target, expectedStateToken: current.stateToken },
    ]);
    assert.equal(moved.quarantined, 1);
    assert.deepEqual(changes, [target]);

    const restored = await service.restore("operation-confirmed");
    assert.equal(restored.restored, 1);
    assert.equal(restored.complete, true);
    assert.deepEqual(changes, [target, target]);
  } finally {
    harness.restore();
  }
});

test("whole-attachment recycle preview waits for the shared analysis lease", async () => {
  const harness = installMaintenanceHarness();
  const figure = makeResult(makeCandidate());
  const service = new FigureResultMaintenanceService({ now: () => NOW });
  let settled = false;
  try {
    harness.addAttachment(4, "ATTACHMENT", "DOC");
    seedAttachment(harness, 4, "ATTACHMENT", [figure]);
    harness.writeBytes(resultPath(4, "ATTACHMENT", figure.id), [1]);
    const release = await acquireFigureResultAttachmentOperationLease(
      4,
      "ATTACHMENT",
      undefined,
      "/data",
    );
    const preview = service
      .previewAttachmentQuarantine({
        attachmentKey: "ATTACHMENT",
        libraryID: 4,
      })
      .finally(() => {
        settled = true;
      });
    await Promise.resolve();
    assert.equal(settled, false);
    release();
    assert.equal((await preview).resultCount, 1);
  } finally {
    harness.restore();
  }
});

test("carries human-approved formula counts through orphan maintenance candidates", async () => {
  const harness = installMaintenanceHarness();
  const formula = makeResult(
    makeCandidate({ comment: "(A1)", tag: "Formula 1" }),
  );
  const service = new FigureResultMaintenanceService({
    createOperationID: () => "operation-orphan-approved",
    now: () => NOW,
  });
  try {
    seedAttachment(harness, 4, "ORPHAN", [formula]);
    harness.writeBytes(resultPath(4, "ORPHAN", formula.id), [1, 2]);
    harness.writeText(
      `/data/formula-forge/results/4/ORPHAN/formula-cases/${formula.id}.json`,
      JSON.stringify(makeApprovedCase(formula.id)),
    );

    const inventory = await service.inspect();
    const candidate = inventory.candidates.find(
      ({ kind }) => kind === "orphaned-attachment",
    );
    assert.ok(candidate);
    assert.equal(candidate.approvedFormulaCount, 1);

    const report = await service.quarantine(inventory.scanToken, [
      candidate.id,
    ]);
    assert.equal(report.quarantined, 1);
    assert.equal(report.approvedFormulaCount, 1);
  } finally {
    harness.restore();
  }
});

test("recycles selected results in schema v2 and restores records, images, and formula cases", async () => {
  const harness = installMaintenanceHarness();
  const figure = makeResult(makeCandidate());
  const formula = makeResult(
    makeCandidate({ comment: "(R1)", rect: [20, 2, 30, 12], tag: "Formula 1" }),
  );
  const service = new FigureResultMaintenanceService({
    createOperationID: () => "result-batch-one",
    now: () => NOW,
  });
  const casePath = `/data/formula-forge/results/4/ATTACHMENT/formula-cases/${formula.id}.json`;
  try {
    harness.addAttachment(4, "ATTACHMENT", "DOC");
    const imageCache: FigureResultImageCache = {
      [formula.id]: createFigureResultImageCacheEntry(
        {
          analysisVersion: 4,
          modelHash: "a".repeat(64),
          previewVersion: "mupdf-region-v1",
        },
        formula,
        "attachment-fingerprint",
      ),
    };
    const translations: FigureResultTranslationCache = {
      [formula.id]: {
        "zotero-pdf-translate/v1:zh-CN": {
          source: formula.comment,
          text: "公式说明",
          translatedAt: new Date(NOW).toISOString(),
        },
      },
    };
    seedAttachment(harness, 4, "ATTACHMENT", [figure, formula], {
      imageCache,
      translations,
    });
    harness.writeBytes(resultPath(4, "ATTACHMENT", figure.id), [1, 2]);
    harness.writeBytes(resultPath(4, "ATTACHMENT", formula.id), [3, 4, 5]);
    harness.writeText(casePath, JSON.stringify(makeApprovedCase(formula.id)));

    const plan = await service.prepareResultRecycle([
      { attachmentKey: "ATTACHMENT", libraryID: 4, resultID: formula.id },
    ]);
    assert.equal(plan.resultCount, 1);
    assert.equal(plan.approvedFormulaCount, 1);
    assert.equal(plan.targets[0].stateToken.length, 64);

    const committed = await service.commitResultRecycle(plan);
    assert.deepEqual(committed.movedResultIDs, [formula.id]);
    assert.equal(committed.failed.length, 0);
    assert.equal(
      harness.exists(resultPath(4, "ATTACHMENT", formula.id)),
      false,
    );
    assert.equal(harness.exists(casePath), false);
    const liveAfter = JSON.parse(
      harness.readText(
        "/data/formula-forge/results/4/ATTACHMENT/manifest.json",
      )!,
    ) as { results: FigureResultRecord[]; schemaVersion: number };
    assert.equal(liveAfter.schemaVersion, 7);
    assert.deepEqual(
      liveAfter.results.map(({ id }) => id),
      [figure.id],
    );
    const operation = JSON.parse(
      harness.readText(
        "/data/formula-forge/recycle/result-batch-one/operation.json",
      )!,
    ) as {
      groups: Array<{ state: string }>;
      operationKind: string;
      schemaVersion: number;
    };
    assert.equal(operation.schemaVersion, 2);
    assert.equal(operation.operationKind, "result-batch");
    assert.equal(operation.groups[0].state, "quarantined");

    const inventory = await service.inspect();
    assert.equal(inventory.recycleBin.operations[0].kind, "result-batch");
    assert.equal(inventory.recycleBin.operations[0].resultCount, 1);
    assert.equal(inventory.recycleBin.operations[0].approvedFormulaCount, 1);
    assert.equal(inventory.recycleBin.operations[0].attachmentCount, 1);

    const restored = await service.restoreRecycleOperation("result-batch-one");
    assert.equal(restored.complete, true);
    assert.equal(restored.restored, 1);
    assert.deepEqual(
      harness.readBytes(resultPath(4, "ATTACHMENT", formula.id)),
      [3, 4, 5],
    );
    assert.equal(harness.exists(casePath), true);
    const liveRestored = JSON.parse(
      harness.readText(
        "/data/formula-forge/results/4/ATTACHMENT/manifest.json",
      )!,
    ) as {
      imageCache: FigureResultImageCache;
      results: FigureResultRecord[];
      schemaVersion: number;
      translations: FigureResultTranslationCache;
    };
    assert.equal(liveRestored.schemaVersion, 7);
    assert.deepEqual(
      liveRestored.results.map(({ id }) => id).sort(),
      [figure.id, formula.id].sort(),
    );
    assert.deepEqual(
      liveRestored.imageCache[formula.id],
      imageCache[formula.id],
    );
    assert.deepEqual(
      liveRestored.translations[formula.id],
      translations[formula.id],
    );
  } finally {
    harness.restore();
  }
});

test("recycles a result when Windows PathUtils rejects embedded separators", async () => {
  const harness = installMaintenanceHarness();
  const figure = makeResult(
    makeCandidate({ comment: "(Windows join)", rect: [20, 2, 30, 12] }),
  );
  const service = new FigureResultMaintenanceService({
    createOperationID: () => "result-batch-windows-join",
    now: () => NOW,
  });
  try {
    harness.addAttachment(4, "ATTACHMENT", "DOC");
    seedAttachment(harness, 4, "ATTACHMENT", [figure]);
    harness.writeBytes(resultPath(4, "ATTACHMENT", figure.id), [4, 2]);

    const permissiveJoin = globalThis.PathUtils.join;
    globalThis.PathUtils = {
      ...globalThis.PathUtils,
      join: (base: string, ...tail: string[]) => {
        if (tail.some((segment) => /[\\/]/.test(segment))) {
          throw new Error(
            "Windows PathUtils.join rejects an embedded separator",
          );
        }
        return permissiveJoin(base, ...tail);
      },
    } as typeof PathUtils;

    const plan = await service.prepareResultRecycle([
      { attachmentKey: "ATTACHMENT", libraryID: 4, resultID: figure.id },
    ]);
    assert.equal(plan.resultCount, 1);
    assert.equal(plan.targets[0].resultID, figure.id);
    const committed = await service.commitResultRecycle(plan);
    assert.equal(committed.failed.length, 0);
    assert.deepEqual(committed.movedResultIDs, [figure.id]);
    assert.equal(harness.exists(resultPath(4, "ATTACHMENT", figure.id)), false);
  } finally {
    harness.restore();
  }
});

test("rejects stale result tokens attachment-atomically and permits cross-attachment partial success", async () => {
  const harness = installMaintenanceHarness();
  const first = makeResult(makeCandidate());
  const second = makeResult(
    makeCandidate({
      comment: "Figure 2",
      rect: [20, 2, 30, 12],
      tag: "Figure 2",
    }),
  );
  const service = new FigureResultMaintenanceService({
    createOperationID: () => "result-batch-partial",
    now: () => NOW,
  });
  try {
    harness.addAttachment(4, "FIRSTATT", "DOC1");
    harness.addAttachment(4, "SECONDATT", "DOC2");
    seedAttachment(harness, 4, "FIRSTATT", [first]);
    seedAttachment(harness, 4, "SECONDATT", [second]);
    harness.writeBytes(resultPath(4, "FIRSTATT", first.id), [1]);
    harness.writeBytes(resultPath(4, "SECONDATT", second.id), [2]);
    const plan = await service.prepareResultRecycle([
      { attachmentKey: "FIRSTATT", libraryID: 4, resultID: first.id },
      { attachmentKey: "SECONDATT", libraryID: 4, resultID: second.id },
    ]);
    harness.writeBytes(resultPath(4, "SECONDATT", second.id), [9, 9]);

    const report = await service.commitResultRecycle(plan);
    assert.deepEqual(report.movedResultIDs, [first.id]);
    assert.equal(report.failed.length, 1);
    assert.deepEqual(report.failed[0].resultIDs, [second.id]);
    assert.equal(harness.exists(resultPath(4, "FIRSTATT", first.id)), false);
    assert.deepEqual(
      harness.readBytes(resultPath(4, "SECONDATT", second.id)),
      [9, 9],
    );
    const operation = JSON.parse(
      harness.readText(
        "/data/formula-forge/recycle/result-batch-partial/operation.json",
      )!,
    ) as { groups: Array<{ attachmentKey: string }> };
    assert.deepEqual(
      operation.groups.map(({ attachmentKey }) => attachmentKey),
      ["FIRSTATT"],
    );

    await assert.rejects(
      service.prepareResultRecycle(
        Array.from({ length: 1_001 }, (_, index) => ({
          attachmentKey: "FIRSTATT",
          libraryID: 4,
          resultID: `result-${index}`,
        })),
      ),
      /limited to 1000 results/,
    );
  } finally {
    harness.restore();
  }
});

test("restores only conflict-free results and keeps the remaining operation restart-safe", async () => {
  const harness = installMaintenanceHarness();
  const first = makeResult(makeCandidate());
  const second = makeResult(
    makeCandidate({
      comment: "Figure 2",
      rect: [20, 2, 30, 12],
      tag: "Figure 2",
    }),
  );
  const service = new FigureResultMaintenanceService({
    createOperationID: () => "result-batch-conflict",
    now: () => NOW,
  });
  const manifestPath = "/data/formula-forge/results/4/ATTACHMENT/manifest.json";
  try {
    harness.addAttachment(4, "ATTACHMENT", "DOC");
    seedAttachment(harness, 4, "ATTACHMENT", [first, second]);
    harness.writeBytes(resultPath(4, "ATTACHMENT", first.id), [1]);
    harness.writeBytes(resultPath(4, "ATTACHMENT", second.id), [2]);
    const plan = await service.prepareResultRecycle([
      { attachmentKey: "ATTACHMENT", libraryID: 4, resultID: first.id },
      { attachmentKey: "ATTACHMENT", libraryID: 4, resultID: second.id },
    ]);
    assert.equal((await service.commitResultRecycle(plan)).failed.length, 0);

    const live = JSON.parse(harness.readText(manifestPath)!) as {
      imageCache: FigureResultImageCache;
      results: FigureResultRecord[];
    };
    live.imageCache[first.id] = {
      analysisVersion: 99,
      fingerprint: "newer-cache",
      modelHash: "b".repeat(64),
      previewVersion: "newer-preview",
      sourceFingerprint: "newer-source",
    };
    harness.writeText(manifestPath, JSON.stringify(live));

    const partial = await service.restoreRecycleOperation(
      "result-batch-conflict",
    );
    assert.equal(partial.restored, 1);
    assert.equal(partial.complete, false);
    assert.equal(partial.conflicts.length, 1);
    const afterPartial = JSON.parse(harness.readText(manifestPath)!) as {
      imageCache: FigureResultImageCache;
      results: FigureResultRecord[];
    };
    assert.deepEqual(
      afterPartial.results.map(({ id }) => id),
      [second.id],
    );
    assert.equal(afterPartial.imageCache[first.id]?.fingerprint, "newer-cache");

    await service.recoverRecycleOperations();
    const operationPath =
      "/data/formula-forge/recycle/result-batch-conflict/operation.json";
    const operation = JSON.parse(harness.readText(operationPath)!) as {
      groups: Array<{ entries: Array<{ resultID: string }>; state: string }>;
    };
    assert.equal(operation.groups[0].state, "quarantined");
    assert.deepEqual(
      operation.groups[0].entries.map(({ resultID }) => resultID),
      [first.id],
    );

    delete afterPartial.imageCache[first.id];
    harness.writeText(manifestPath, JSON.stringify(afterPartial));
    const completed = await service.restoreRecycleOperation(
      "result-batch-conflict",
    );
    assert.equal(completed.restored, 1);
    assert.equal(completed.complete, true);
    assert.equal(harness.exists(operationPath), false);
  } finally {
    harness.restore();
  }
});

test("does not bind a newly created formula case to a recycled result", async () => {
  const harness = installMaintenanceHarness();
  const formula = makeResult(
    makeCandidate({ comment: "(N1)", tag: "Formula 1" }),
  );
  const service = new FigureResultMaintenanceService({
    createOperationID: () => "result-batch-new-case",
    now: () => NOW,
  });
  const casePath = `/data/formula-forge/results/4/ATTACHMENT/formula-cases/${formula.id}.json`;
  try {
    harness.addAttachment(4, "ATTACHMENT", "DOC");
    seedAttachment(harness, 4, "ATTACHMENT", [formula]);
    harness.writeBytes(resultPath(4, "ATTACHMENT", formula.id), [1, 2]);
    const plan = await service.prepareResultRecycle([
      { attachmentKey: "ATTACHMENT", libraryID: 4, resultID: formula.id },
    ]);
    assert.equal((await service.commitResultRecycle(plan)).failed.length, 0);

    const newerCase = JSON.stringify(makeApprovedCase(formula.id));
    harness.writeText(casePath, newerCase);
    const conflicted = await service.restoreRecycleOperation(
      "result-batch-new-case",
    );
    assert.equal(conflicted.restored, 0);
    assert.equal(conflicted.conflicts.length, 1);
    assert.equal(harness.readText(casePath), newerCase);

    harness.delete(casePath);
    const restored = await service.restoreRecycleOperation(
      "result-batch-new-case",
    );
    assert.equal(restored.restored, 1);
    assert.equal(restored.complete, true);
  } finally {
    harness.restore();
  }
});

test("recovers prepared-after state and never auto-purges a corrupt v2 payload", async () => {
  const harness = installMaintenanceHarness();
  const figure = makeResult(makeCandidate());
  const service = new FigureResultMaintenanceService({
    createOperationID: () => "result-batch-recovery",
    now: () => NOW,
  });
  const operationPath =
    "/data/formula-forge/recycle/result-batch-recovery/operation.json";
  try {
    harness.addAttachment(4, "ATTACHMENT", "DOC");
    seedAttachment(harness, 4, "ATTACHMENT", [figure]);
    harness.writeBytes(resultPath(4, "ATTACHMENT", figure.id), [1, 2, 3]);
    const plan = await service.prepareResultRecycle([
      { attachmentKey: "ATTACHMENT", libraryID: 4, resultID: figure.id },
    ]);
    assert.equal((await service.commitResultRecycle(plan)).failed.length, 0);

    const operation = JSON.parse(harness.readText(operationPath)!) as {
      groups: Array<{ state: string }>;
    };
    operation.groups[0].state = "prepared";
    harness.writeText(operationPath, JSON.stringify(operation));
    harness.writeBytes(resultPath(4, "ATTACHMENT", figure.id), [1, 2, 3]);
    await service.recoverRecycleOperations();
    const recovered = JSON.parse(harness.readText(operationPath)!) as {
      groups: Array<{ state: string }>;
    };
    assert.equal(recovered.groups[0].state, "quarantined");
    assert.equal(harness.exists(resultPath(4, "ATTACHMENT", figure.id)), false);

    const payloadPath = `/data/formula-forge/recycle/result-batch-recovery/payload-v2/groups/4/ATTACHMENT/${figure.id}/image.png`;
    harness.writeBytes(payloadPath, [9, 9, 9]);
    await service.recoverRecycleOperations();
    const purge = await service.purgeExpired(
      NOW + FIGURE_RESULT_RECYCLE_RETENTION_MS,
    );
    assert.equal(purge.purged, 0);
    assert.equal(purge.failed.length, 1);
    assert.equal(harness.exists(operationPath), true);
    const inventory = await service.inspect();
    assert.equal(inventory.recycleBin.operationCount, 0);
    assert.ok(
      inventory.diagnostics.some(
        ({ kind, relativePath }) =>
          kind === "invalid-recycle-operation" &&
          relativePath === "recycle/result-batch-recovery",
      ),
    );
  } finally {
    harness.restore();
  }
});

test("preserves unrelated raw manifest metadata across result recycle and restore", async () => {
  const harness = installMaintenanceHarness();
  const first = makeResult(makeCandidate());
  const second = makeResult(
    makeCandidate({
      comment: "Figure 2",
      rect: [20, 2, 30, 12],
      tag: "Figure 2",
    }),
  );
  const service = new FigureResultMaintenanceService({
    createOperationID: () => "result-batch-raw-metadata",
    now: () => NOW,
  });
  const manifestPath = "/data/formula-forge/results/4/ATTACHMENT/manifest.json";
  const orphanID = "orphan-metadata";
  const orphanImageCache = { marker: "preserve-image-cache" };
  const orphanTranslations = {
    "zh-CN": {
      source: "orphan source",
      text: "保留",
      translatedAt: new Date(NOW).toISOString(),
    },
  };
  const staleTargetImageCache = {
    analysisVersion: 4,
    fingerprint: "stale-result-fingerprint",
    modelHash: "a".repeat(64),
    previewVersion: "mupdf-region-v1",
    sourceFingerprint: "stale-source-fingerprint",
  };
  const staleTargetTranslations = {
    "zotero-pdf-translate/v1:zh-CN": {
      source: "stale source text",
      text: "旧译文",
      translatedAt: new Date(NOW).toISOString(),
    },
  };
  try {
    harness.addAttachment(4, "ATTACHMENT", "DOC");
    seedAttachment(harness, 4, "ATTACHMENT", [first, second]);
    harness.writeBytes(resultPath(4, "ATTACHMENT", first.id), [1]);
    harness.writeBytes(resultPath(4, "ATTACHMENT", second.id), [2]);
    const raw = JSON.parse(harness.readText(manifestPath)!) as {
      imageCache: Record<string, unknown>;
      translations: Record<string, unknown>;
    };
    raw.imageCache[orphanID] = orphanImageCache;
    raw.translations[orphanID] = orphanTranslations;
    raw.imageCache[first.id] = staleTargetImageCache;
    raw.translations[first.id] = staleTargetTranslations;
    harness.writeText(manifestPath, JSON.stringify(raw));

    const plan = await service.prepareResultRecycle([
      { attachmentKey: "ATTACHMENT", libraryID: 4, resultID: first.id },
    ]);
    assert.equal((await service.commitResultRecycle(plan)).failed.length, 0);
    const recycled = JSON.parse(harness.readText(manifestPath)!) as {
      imageCache: Record<string, unknown>;
      translations: Record<string, unknown>;
    };
    assert.deepEqual(recycled.imageCache[orphanID], orphanImageCache);
    assert.deepEqual(recycled.translations[orphanID], orphanTranslations);
    assert.equal(recycled.imageCache[first.id], undefined);
    assert.equal(recycled.translations[first.id], undefined);

    assert.equal(
      (await service.restoreRecycleOperation("result-batch-raw-metadata"))
        .complete,
      true,
    );
    const restored = JSON.parse(harness.readText(manifestPath)!) as {
      imageCache: Record<string, unknown>;
      translations: Record<string, unknown>;
    };
    assert.deepEqual(restored.imageCache[orphanID], orphanImageCache);
    assert.deepEqual(restored.translations[orphanID], orphanTranslations);
    assert.deepEqual(restored.imageCache[first.id], staleTargetImageCache);
    assert.deepEqual(restored.translations[first.id], staleTargetTranslations);
  } finally {
    harness.restore();
  }
});

test("restart recovery after a partial restore keeps conflicted entry payloads", async () => {
  const harness = installMaintenanceHarness();
  const first = makeResult(makeCandidate());
  const second = makeResult(
    makeCandidate({
      comment: "Figure 2",
      rect: [20, 2, 30, 12],
      tag: "Figure 2",
    }),
  );
  const operationID = "result-batch-restore-interrupt";
  const service = new FigureResultMaintenanceService({
    createOperationID: () => operationID,
    now: () => NOW,
  });
  const manifestPath = "/data/formula-forge/results/4/ATTACHMENT/manifest.json";
  const operationPath = `/data/formula-forge/recycle/${operationID}/operation.json`;
  const firstPayload = `/data/formula-forge/recycle/${operationID}/payload-v2/groups/4/ATTACHMENT/${first.id}`;
  const secondPayload = `/data/formula-forge/recycle/${operationID}/payload-v2/groups/4/ATTACHMENT/${second.id}`;
  try {
    harness.addAttachment(4, "ATTACHMENT", "DOC");
    seedAttachment(harness, 4, "ATTACHMENT", [first, second]);
    harness.writeBytes(resultPath(4, "ATTACHMENT", first.id), [1]);
    harness.writeBytes(resultPath(4, "ATTACHMENT", second.id), [2]);
    const plan = await service.prepareResultRecycle([
      { attachmentKey: "ATTACHMENT", libraryID: 4, resultID: first.id },
      { attachmentKey: "ATTACHMENT", libraryID: 4, resultID: second.id },
    ]);
    assert.equal((await service.commitResultRecycle(plan)).failed.length, 0);

    const live = JSON.parse(harness.readText(manifestPath)!) as {
      imageCache: Record<string, unknown>;
    };
    live.imageCache[first.id] = { marker: "newer-conflict" };
    harness.writeText(manifestPath, JSON.stringify(live));

    const originalRemove = IOUtils.remove.bind(IOUtils);
    let interrupted = false;
    IOUtils.remove = async (path, options) => {
      if (!interrupted && path.replace(/\\/g, "/") === secondPayload) {
        interrupted = true;
        throw new Error("simulated interruption after live manifest commit");
      }
      return originalRemove(path, options);
    };
    const interruptedRestore =
      await service.restoreRecycleOperation(operationID);
    IOUtils.remove = originalRemove;
    assert.equal(interrupted, true);
    assert.equal(interruptedRestore.complete, false);
    assert.equal(harness.exists(firstPayload), true);
    assert.equal(harness.exists(secondPayload), true);

    await service.recoverRecycleOperations();
    const recovered = JSON.parse(harness.readText(operationPath)!) as {
      groups: Array<{
        entries: Array<{ resultID: string }>;
        state: string;
        transition?: unknown;
      }>;
    };
    assert.equal(recovered.groups[0].state, "quarantined");
    assert.equal(recovered.groups[0].transition, undefined);
    assert.deepEqual(
      recovered.groups[0].entries.map(({ resultID }) => resultID),
      [first.id],
    );
    assert.equal(harness.exists(firstPayload), true);
    assert.equal(harness.exists(secondPayload), false);
  } finally {
    harness.restore();
  }
});

test("manual restore rejects mixed transaction state and tampered state tokens", async () => {
  const harness = installMaintenanceHarness();
  const figure = makeResult(makeCandidate());
  const operationID = "result-batch-state-evidence";
  const service = new FigureResultMaintenanceService({
    createOperationID: () => operationID,
    now: () => NOW,
  });
  const operationPath = `/data/formula-forge/recycle/${operationID}/operation.json`;
  const manifestPath = "/data/formula-forge/results/4/ATTACHMENT/manifest.json";
  try {
    harness.addAttachment(4, "ATTACHMENT", "DOC");
    seedAttachment(harness, 4, "ATTACHMENT", [figure]);
    harness.writeBytes(resultPath(4, "ATTACHMENT", figure.id), [1]);
    const plan = await service.prepareResultRecycle([
      { attachmentKey: "ATTACHMENT", libraryID: 4, resultID: figure.id },
    ]);
    assert.equal((await service.commitResultRecycle(plan)).failed.length, 0);

    const prepared = JSON.parse(harness.readText(operationPath)!) as {
      groups: Array<{
        entries: Array<{ stateToken: string }>;
        state: string;
      }>;
    };
    prepared.groups[0].state = "prepared";
    harness.writeText(operationPath, JSON.stringify(prepared));
    const live = JSON.parse(harness.readText(manifestPath)!) as {
      updatedAt: string;
    };
    live.updatedAt = new Date(NOW + 1_000).toISOString();
    harness.writeText(manifestPath, JSON.stringify(live));
    await assert.rejects(
      service.restoreRecycleOperation(operationID),
      /mixed manifest state/,
    );
    assert.equal(harness.exists(operationPath), true);

    prepared.groups[0].state = "quarantined";
    prepared.groups[0].entries[0].stateToken = "0".repeat(64);
    harness.writeText(operationPath, JSON.stringify(prepared));
    await assert.rejects(
      service.restoreRecycleOperation(operationID),
      /state token is invalid/,
    );
    assert.equal(harness.exists(operationPath), true);
  } finally {
    harness.restore();
  }
});

interface MemoryEntry {
  data?: string | Uint8Array;
  lastModified: number;
  type: "directory" | "regular";
}

interface MaintenanceHarness {
  addAttachment(
    libraryID: number,
    attachmentKey: string,
    documentKey: string,
    deleted?: boolean,
  ): void;
  delete(path: string): void;
  exists(path: string): boolean;
  readBytes(path: string): number[] | undefined;
  readText(path: string): string | undefined;
  restore(): void;
  writeBytes(path: string, bytes: number[], modified?: number): void;
  writeText(path: string, text: string, modified?: number): void;
}

function installMaintenanceHarness(): MaintenanceHarness {
  const previousIOUtils = globalThis.IOUtils;
  const previousPathUtils = globalThis.PathUtils;
  const previousZotero = globalThis.Zotero;
  const entries = new Map<string, MemoryEntry>();
  const items = new Map<string, Zotero.Item>();
  let clock = NOW;

  const normalize = (path: string): string =>
    path
      .replace(/\\/g, "/")
      .replace(/\/{2,}/g, "/")
      .replace(/\/$/, "");
  const ensureDirectory = (path: string): void => {
    const normalized = normalize(path);
    const parts = normalized.split("/").filter(Boolean);
    let current = normalized.startsWith("/") ? "" : (parts.shift() ?? "");
    for (const part of normalized.startsWith("/")
      ? parts
      : [current, ...parts]) {
      if (!part) continue;
      current = `${current}/${part}`;
      entries.set(current, {
        lastModified: clock,
        type: "directory",
      });
    }
  };
  const setFile = (
    path: string,
    data: string | Uint8Array,
    lastModified = clock,
  ): void => {
    const normalized = normalize(path);
    const parent = parentPath(normalized);
    if (parent) ensureDirectory(parent);
    entries.set(normalized, { data, lastModified, type: "regular" });
  };
  const remove = (path: string, recursive = false): void => {
    const normalized = normalize(path);
    entries.delete(normalized);
    if (recursive) {
      for (const candidate of [...entries.keys()]) {
        if (candidate.startsWith(`${normalized}/`)) entries.delete(candidate);
      }
    }
  };

  globalThis.PathUtils = {
    filename: (path: string) => normalize(path).split("/").at(-1) ?? "",
    join: (...parts: string[]) => normalize(parts.join("/")),
    normalize,
    parent: (path: string) => parentPath(normalize(path)),
  } as unknown as typeof PathUtils;
  globalThis.IOUtils = {
    exists: async (path: string) => entries.has(normalize(path)),
    getChildren: async (path: string) => {
      const normalized = normalize(path);
      const prefix = `${normalized}/`;
      return [
        ...new Set(
          [...entries.keys()]
            .filter((candidate) => candidate.startsWith(prefix))
            .map(
              (candidate) =>
                `${normalized}/${candidate.slice(prefix.length).split("/")[0]}`,
            ),
        ),
      ].sort();
    },
    makeDirectory: async (path: string) => ensureDirectory(path),
    move: async (
      source: string,
      destination: string,
      options?: { noOverwrite?: boolean },
    ) => {
      const normalizedSource = normalize(source);
      const normalizedDestination = normalize(destination);
      const sourceEntry = entries.get(normalizedSource);
      if (!sourceEntry) throw new Error(`Missing source: ${source}`);
      if (options?.noOverwrite && entries.has(normalizedDestination)) {
        throw new Error(`Destination exists: ${destination}`);
      }
      const moving = [...entries.entries()].filter(
        ([path]) =>
          path === normalizedSource || path.startsWith(`${normalizedSource}/`),
      );
      const destinationParent = parentPath(normalizedDestination);
      if (destinationParent) ensureDirectory(destinationParent);
      for (const [path] of moving) entries.delete(path);
      for (const [path, entry] of moving) {
        entries.set(
          `${normalizedDestination}${path.slice(normalizedSource.length)}`,
          entry,
        );
      }
    },
    read: async (path: string) => {
      const data = entries.get(normalize(path))?.data;
      if (!(data instanceof Uint8Array))
        throw new Error(`Missing bytes: ${path}`);
      return Uint8Array.from(data);
    },
    readUTF8: async (path: string) => {
      const data = entries.get(normalize(path))?.data;
      if (typeof data !== "string") throw new Error(`Missing text: ${path}`);
      return data;
    },
    remove: async (
      path: string,
      options?: { ignoreAbsent?: boolean; recursive?: boolean },
    ) => {
      const normalized = normalize(path);
      if (!entries.has(normalized) && !options?.ignoreAbsent) {
        throw new Error(`Missing path: ${path}`);
      }
      remove(normalized, options?.recursive);
    },
    stat: async (path: string) => {
      const entry = entries.get(normalize(path));
      if (!entry) throw new Error(`Missing path: ${path}`);
      const size =
        typeof entry.data === "string"
          ? new TextEncoder().encode(entry.data).byteLength
          : (entry.data?.byteLength ?? 0);
      return {
        lastModified: entry.lastModified,
        size,
        type: entry.type,
      };
    },
    write: async (path: string, value: Uint8Array) => {
      setFile(path, Uint8Array.from(value), ++clock);
      return value.byteLength;
    },
    writeUTF8: async (path: string, value: string) => {
      setFile(path, value, ++clock);
      return new TextEncoder().encode(value).byteLength;
    },
  } as unknown as typeof IOUtils;
  globalThis.Zotero = {
    DataDirectory: { dir: "/data" },
    File: {
      pathToFile: () => ({ isSymlink: () => false }),
      reveal: async () => undefined,
    },
    Items: {
      getByLibraryAndKeyAsync: async (libraryID: number, key: string) =>
        items.get(`${libraryID}/${key}`) ?? false,
    },
    logError: () => undefined,
  } as unknown as typeof Zotero;
  ensureDirectory("/data");

  return {
    addAttachment: (libraryID, attachmentKey, documentKey, deleted = false) => {
      const parent = {
        getField: () => `Document ${documentKey}`,
        key: documentKey,
      } as unknown as Zotero.Item;
      items.set(`${libraryID}/${attachmentKey}`, {
        deleted,
        getField: () => `Attachment ${attachmentKey}`,
        isAttachment: () => true,
        key: attachmentKey,
        libraryID,
        parentItem: parent,
      } as unknown as Zotero.Item);
    },
    delete: (path) => remove(path, true),
    exists: (path) => entries.has(normalize(path)),
    readBytes: (path) => {
      const data = entries.get(normalize(path))?.data;
      return data instanceof Uint8Array ? [...data] : undefined;
    },
    readText: (path) => {
      const data = entries.get(normalize(path))?.data;
      return typeof data === "string" ? data : undefined;
    },
    restore: () => {
      globalThis.IOUtils = previousIOUtils;
      globalThis.PathUtils = previousPathUtils;
      globalThis.Zotero = previousZotero;
    },
    writeBytes: (path, bytes, modified = ++clock) =>
      setFile(path, Uint8Array.from(bytes), modified),
    writeText: (path, text, modified = ++clock) =>
      setFile(path, text, modified),
  };
}

function seedAttachment(
  harness: MaintenanceHarness,
  libraryID: number,
  attachmentKey: string,
  results: FigureResultRecord[],
  options: {
    imageCache?: FigureResultImageCache;
    translations?: FigureResultTranslationCache;
  } = {},
): void {
  harness.writeText(
    `/data/formula-forge/results/${libraryID}/${attachmentKey}/manifest.json`,
    serializeFigureResultManifest(
      createFigureResultManifest({
        analysisIdentity: {
          analysisVersion: 4,
          modelHash: "a".repeat(64),
          previewVersion: "mupdf-region-v1",
        },
        attachmentKey,
        imageCache: options.imageCache,
        libraryID,
        results,
        translations: options.translations ?? {},
        updatedAt: new Date(NOW).toISOString(),
      }),
    ),
  );
}

function makeCandidate(
  overrides: Partial<AnnotationCandidate> = {},
): AnnotationCandidate {
  return {
    comment: "Figure 1. Caption",
    pageIndex: 0,
    rect: [1, 2, 10, 12],
    tag: "Figure 1",
    ...overrides,
  };
}

function makeResult(candidate: AnnotationCandidate): FigureResultRecord {
  const record = createFigureResultRecord(candidate, "placeholder");
  return { ...record, imageFile: `images/${record.id}.png` };
}

function makeApprovedCase(resultId: string): object {
  const latex = "x^2";
  const timestamp = new Date(NOW).toISOString();
  return {
    candidates: [
      {
        createdAt: timestamp,
        id: "candidate-one",
        imageIdentity: "image-identity",
        latex,
        normalizedHash: getFormulaLatexHash(latex),
        source: "human-edit",
      },
    ],
    createdAt: timestamp,
    imageIdentity: "image-identity",
    resultId,
    revision: 2,
    reviews: [
      {
        candidateId: "candidate-one",
        createdAt: timestamp,
        decision: "accept",
        id: "review-one",
        kind: "human",
      },
    ],
    runs: [],
    schemaVersion: 1,
    selectedCandidateId: "candidate-one",
    status: "approved",
    updatedAt: timestamp,
  };
}

function resultPath(
  libraryID: number,
  attachmentKey: string,
  resultID: string,
): string {
  return `/data/formula-forge/results/${libraryID}/${attachmentKey}/images/${resultID}.png`;
}

function parentPath(path: string): string | null {
  const normalized = path.replace(/[\\/]+$/, "");
  const index = normalized.lastIndexOf("/");
  return index <= 0 ? null : normalized.slice(0, index);
}
