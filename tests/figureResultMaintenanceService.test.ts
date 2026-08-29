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
  createFigureResultManifest,
  serializeFigureResultManifest,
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
        libraryID,
        results,
        translations: {},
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
