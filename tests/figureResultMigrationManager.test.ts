import * as assert from "node:assert/strict";
import { createHash } from "node:crypto";
import { existsSync, readFileSync } from "node:fs";
import { resolve } from "node:path";
import test from "node:test";
import {
  FigureResultMigrationManager,
  FigureResultMigrationRollbackError,
  type MigrationBackupManifestV1,
  type MigrationBackupState,
} from "../src/services/results/figureResultMigrationManager";
import { FigureResultStore } from "../src/services/results/figureResultStore";
import { installMemoryIO } from "./helpers/memoryIO";

const BACKUP_ROOT = "/data/formula-forge/migration-backups";
const ATTACHMENT_DIRECTORY = "/data/formula-forge/results/4/ATTACHMENT";
const OPERATION_DIRECTORY = `${BACKUP_ROOT}/4/ATTACHMENT`;
const OLD_MANIFEST = '{"schemaVersion":6,"results":[]}';
const NEW_MANIFEST = '{"schemaVersion":7,"results":[]}';
const NEW_CASE = '{"schemaVersion":1,"resultId":"result-1"}';
const FIXTURE_RESULT_ID = "1-e5mt6f";

test("keeps complete non-empty v1-v7 and beta.10 directory fixtures", () => {
  const expectedSchemas = new Map([
    ["v1", 1],
    ["v2", 2],
    ["v3", 3],
    ["v4", 4],
    ["v5", 5],
    ["v6", 6],
    ["v7", 7],
    ["beta.10", 7],
  ]);

  for (const [fixture, schemaVersion] of expectedSchemas) {
    const source = readFixture(fixture);
    const parsed = JSON.parse(source) as {
      attachmentKey?: unknown;
      libraryID?: unknown;
      results?: Array<{ id?: unknown; imageFile?: unknown }>;
      schemaVersion?: unknown;
    };
    assert.equal(parsed.attachmentKey, "ATTACHMENT", fixture);
    assert.equal(parsed.libraryID, 4, fixture);
    assert.equal(parsed.schemaVersion, schemaVersion, fixture);
    assert.equal(parsed.results?.length, 1, fixture);
    assert.equal(parsed.results?.[0]?.id, FIXTURE_RESULT_ID, fixture);
    assert.equal(
      parsed.results?.[0]?.imageFile,
      `images/${FIXTURE_RESULT_ID}.png`,
      fixture,
    );
    assert.equal(source.endsWith("\n"), true, `${fixture} final newline`);
    const image = readFileSync(
      getFixturePath(fixture, "images", `${FIXTURE_RESULT_ID}.png`),
    );
    assert.deepEqual(
      [...image.subarray(0, 8)],
      [137, 80, 78, 71, 13, 10, 26, 10],
      `${fixture} PNG signature`,
    );
    if (schemaVersion === 7) {
      assert.equal(
        existsSync(
          getFixturePath(fixture, "formula-cases", `${FIXTURE_RESULT_ID}.json`),
        ),
        true,
        `${fixture} detached formula case`,
      );
    }
  }
});

for (const fixture of ["v1", "v2", "v3", "v4", "v5", "v6"]) {
  test(`migrates the complete ${fixture} fixture through FigureResultStore`, async () => {
    const harness = installHarness();
    seedFixture(harness.io, fixture);
    const originalImage = harness.io.readBytes(getFixtureImageTargetPath());
    const store = new FigureResultStore();
    try {
      const results = await store.list(harness.item);
      const cases = await store.listFormulaCases(harness.item);

      assert.equal(results.length, 1);
      assert.equal(results[0].id, FIXTURE_RESULT_ID);
      assert.equal(cases.length, 1);
      assert.equal(cases[0].result.id, FIXTURE_RESULT_ID);
      assert.deepEqual(
        harness.io.readBytes(getFixtureImageTargetPath()),
        originalImage,
      );
      assert.equal(
        JSON.parse(
          harness.io.readText(`${ATTACHMENT_DIRECTORY}/manifest.json`) ??
            "null",
        ).schemaVersion,
        7,
      );
      assert.equal(
        harness.io.operations.textWrites.some((path) => path.endsWith(".png")),
        false,
      );
      assert.equal(await IOUtils.exists(OPERATION_DIRECTORY), false);
      if (fixture === "v6") {
        assert.equal(results[0].latex, "\\int_0^1 x\\,dx");
        assert.equal(
          JSON.parse(
            harness.io.readText(
              `${ATTACHMENT_DIRECTORY}/formula-cases/${FIXTURE_RESULT_ID}.json`,
            ) ?? "null",
          ).candidates.length,
          1,
        );
      }

      const writesAfterMigration = harness.io.operations.textWrites.length;
      await store.list(harness.item);
      assert.equal(
        harness.io.operations.textWrites.length,
        writesAfterMigration,
        `${fixture} repeated migration`,
      );
    } finally {
      harness.restore();
    }
  });
}

for (const fixture of ["v7", "beta.10"]) {
  test(`reads the complete ${fixture} fixture with zero writes`, async () => {
    const harness = installHarness();
    seedFixture(harness.io, fixture);
    const store = new FigureResultStore();
    const manifestBefore = harness.io.readText(
      `${ATTACHMENT_DIRECTORY}/manifest.json`,
    );
    const caseBefore = harness.io.readText(
      `${ATTACHMENT_DIRECTORY}/formula-cases/${FIXTURE_RESULT_ID}.json`,
    );
    const imageBefore = harness.io.readBytes(getFixtureImageTargetPath());
    try {
      const results = await store.list(harness.item);
      const cases = await store.listFormulaCases(harness.item);

      assert.equal(results.length, 1);
      assert.equal(cases.length, 1);
      assert.equal(
        harness.io.readText(`${ATTACHMENT_DIRECTORY}/manifest.json`),
        manifestBefore,
      );
      assert.equal(
        harness.io.readText(
          `${ATTACHMENT_DIRECTORY}/formula-cases/${FIXTURE_RESULT_ID}.json`,
        ),
        caseBefore,
      );
      assert.deepEqual(
        harness.io.readBytes(getFixtureImageTargetPath()),
        imageBefore,
      );
      assert.deepEqual(harness.io.operations.textWrites, []);
      assert.deepEqual(harness.io.operations.writes, []);
      assert.deepEqual(harness.io.operations.directories, []);
      assert.equal(await IOUtils.exists(OPERATION_DIRECTORY), false);
    } finally {
      harness.restore();
    }
  });
}

test("migrates only declared JSON files and removes a committed backup", async () => {
  const harness = installHarness();
  const manager = new FigureResultMigrationManager(BACKUP_ROOT);
  const imagePath = `${ATTACHMENT_DIRECTORY}/images/result-1.png`;
  const image = Uint8Array.from([137, 80, 78, 71]);
  harness.io.writeText(`${ATTACHMENT_DIRECTORY}/manifest.json`, OLD_MANIFEST);
  harness.io.writeBytes(imagePath, image);
  try {
    await manager.migrate({
      attachmentDirectory: ATTACHMENT_DIRECTORY,
      attachmentKey: "ATTACHMENT",
      files: [
        { relativePath: "manifest.json", source: NEW_MANIFEST },
        { relativePath: "formula-cases/result-1.json", source: NEW_CASE },
      ],
      libraryID: 4,
      sourceSchemaVersion: 6,
      targetSchemaVersion: 7,
    });

    assert.equal(
      harness.io.readText(`${ATTACHMENT_DIRECTORY}/manifest.json`),
      NEW_MANIFEST,
    );
    assert.equal(
      harness.io.readText(
        `${ATTACHMENT_DIRECTORY}/formula-cases/result-1.json`,
      ),
      NEW_CASE,
    );
    assert.deepEqual(harness.io.readBytes(imagePath), [...image]);
    assert.equal(await IOUtils.exists(OPERATION_DIRECTORY), false);
    assert.equal(
      harness.io.operations.textWrites.some((path) => path.endsWith(".png")),
      false,
    );
    assert.equal(
      harness.io.operations.textWrites.some((path) => path.includes("before-")),
      true,
    );
  } finally {
    harness.restore();
  }
});

test("treats an empty migration plan as a byte-for-byte zero-write operation", async () => {
  for (const fixture of ["v7", "beta.10"]) {
    const harness = installHarness();
    const manager = new FigureResultMigrationManager(BACKUP_ROOT);
    const manifestPath = `${ATTACHMENT_DIRECTORY}/manifest.json`;
    const source = readFixture(fixture);
    harness.io.writeText(manifestPath, source);
    const writesBefore = harness.io.operations.textWrites.length;
    const directoriesBefore = harness.io.operations.directories.length;
    try {
      await manager.migrate({
        attachmentDirectory: ATTACHMENT_DIRECTORY,
        attachmentKey: "ATTACHMENT",
        files: [],
        libraryID: 4,
        sourceSchemaVersion: 7,
        targetSchemaVersion: 8,
      });

      assert.equal(harness.io.readText(manifestPath), source, fixture);
      assert.equal(
        harness.io.operations.textWrites.length,
        writesBefore,
        fixture,
      );
      assert.equal(
        harness.io.operations.directories.length,
        directoriesBefore,
        fixture,
      );
      assert.equal(await IOUtils.exists(OPERATION_DIRECTORY), false, fixture);
    } finally {
      harness.restore();
    }
  }
});

const recoveryCases: Array<{
  expected: "after" | "before";
  state: MigrationBackupState;
  targets: "after" | "before" | "mixed";
}> = [
  { expected: "before", state: "prepared", targets: "before" },
  { expected: "before", state: "applying", targets: "mixed" },
  { expected: "after", state: "verifying", targets: "after" },
  { expected: "after", state: "committed", targets: "after" },
  { expected: "before", state: "rollback-needed", targets: "mixed" },
  { expected: "before", state: "rollback-failed", targets: "mixed" },
];

for (const recoveryCase of recoveryCases) {
  test(`recovers a ${recoveryCase.state} migration from ${recoveryCase.targets} targets`, async () => {
    const harness = installHarness();
    const manager = new FigureResultMigrationManager(BACKUP_ROOT);
    const journal = seedRecoveryOperation(
      harness.io,
      recoveryCase.state,
      recoveryCase.targets,
    );
    try {
      await manager.recoverAttachment(4, "ATTACHMENT", ATTACHMENT_DIRECTORY);

      assert.equal(
        harness.io.readText(`${ATTACHMENT_DIRECTORY}/manifest.json`),
        recoveryCase.expected === "after" ? NEW_MANIFEST : OLD_MANIFEST,
      );
      assert.equal(
        harness.io.readText(
          `${ATTACHMENT_DIRECTORY}/formula-cases/result-1.json`,
        ),
        recoveryCase.expected === "after" ? NEW_CASE : undefined,
      );
      assert.equal(await IOUtils.exists(OPERATION_DIRECTORY), false);
      assert.equal(
        await IOUtils.exists(
          `${OPERATION_DIRECTORY}/manifest.json.part-${journal.operationID}`,
        ),
        false,
      );
      assert.equal(
        await IOUtils.exists(
          `${ATTACHMENT_DIRECTORY}/manifest.json.part-${journal.operationID}`,
        ),
        false,
      );
      assert.equal(
        await IOUtils.exists(
          `${ATTACHMENT_DIRECTORY}/formula-cases/result-1.json.part-${journal.operationID}`,
        ),
        false,
      );
    } finally {
      harness.restore();
    }
  });
}

test("preserves targets changed after commit and only cleans migration residue", async () => {
  const harness = installHarness();
  const manager = new FigureResultMigrationManager(BACKUP_ROOT);
  const journal = seedRecoveryOperation(harness.io, "committed", "mixed");
  const externalManifest = '{"schemaVersion":7,"results":["external-change"]}';
  harness.io.writeText(
    `${ATTACHMENT_DIRECTORY}/manifest.json`,
    externalManifest,
  );
  try {
    await manager.recoverAttachment(4, "ATTACHMENT", ATTACHMENT_DIRECTORY);
    assert.equal(
      harness.io.readText(`${ATTACHMENT_DIRECTORY}/manifest.json`),
      externalManifest,
    );
    assert.equal(await IOUtils.exists(OPERATION_DIRECTORY), false);
    assert.equal(
      await IOUtils.exists(
        `${ATTACHMENT_DIRECTORY}/manifest.json.part-${journal.operationID}`,
      ),
      false,
    );
  } finally {
    harness.restore();
  }
});

test("does not block a committed migration when a temporary file stays locked", async () => {
  const harness = installHarness();
  const manager = new FigureResultMigrationManager(BACKUP_ROOT);
  const journal = seedRecoveryOperation(harness.io, "committed", "after");
  const lockedPart = `${ATTACHMENT_DIRECTORY}/manifest.json.part-${journal.operationID}`;
  const originalRemove = IOUtils.remove.bind(IOUtils);
  IOUtils.remove = async (path: string, options) => {
    if (path === lockedPart) throw new Error("simulated locked committed part");
    return originalRemove(path, options);
  };
  try {
    await manager.recoverAttachment(4, "ATTACHMENT", ATTACHMENT_DIRECTORY);
    assert.equal(
      harness.io.readText(`${ATTACHMENT_DIRECTORY}/manifest.json`),
      NEW_MANIFEST,
    );
    assert.equal(await IOUtils.exists(OPERATION_DIRECTORY), false);
    assert.equal(await IOUtils.exists(lockedPart), true);
    assert.equal(harness.loggedErrors.length, 1);
  } finally {
    harness.restore();
  }
});

test("rolls back all targets after an atomic move failure", async () => {
  const harness = installHarness();
  const manager = new FigureResultMigrationManager(BACKUP_ROOT);
  const manifestPath = `${ATTACHMENT_DIRECTORY}/manifest.json`;
  harness.io.writeText(manifestPath, OLD_MANIFEST);
  const originalMove = IOUtils.move.bind(IOUtils);
  let targetMoveCount = 0;
  IOUtils.move = async (source: string, destination: string, options) => {
    if (destination === manifestPath && targetMoveCount++ === 0) {
      throw new Error("simulated atomic move failure");
    }
    return originalMove(source, destination, options);
  };
  try {
    await assert.rejects(
      manager.migrate({
        attachmentDirectory: ATTACHMENT_DIRECTORY,
        attachmentKey: "ATTACHMENT",
        files: [{ relativePath: "manifest.json", source: NEW_MANIFEST }],
        libraryID: 4,
        sourceSchemaVersion: 6,
        targetSchemaVersion: 7,
      }),
      /simulated atomic move failure/,
    );
    assert.equal(harness.io.readText(manifestPath), OLD_MANIFEST);
    assert.equal(await IOUtils.exists(OPERATION_DIRECTORY), false);
    assert.equal(
      (await IOUtils.getChildren(ATTACHMENT_DIRECTORY)).some((path) =>
        path.includes(".part-"),
      ),
      false,
    );
  } finally {
    harness.restore();
  }
});

test("retains the newest backup and rollback-failed journal when rollback also fails", async () => {
  const harness = installHarness();
  const manager = new FigureResultMigrationManager(BACKUP_ROOT);
  const manifestPath = `${ATTACHMENT_DIRECTORY}/manifest.json`;
  harness.io.writeText(manifestPath, OLD_MANIFEST);
  const originalMove = IOUtils.move.bind(IOUtils);
  let journalMoveCount = 0;
  let targetMoveCount = 0;
  IOUtils.move = async (source: string, destination: string, options) => {
    if (
      destination === `${OPERATION_DIRECTORY}/manifest.json` &&
      ++journalMoveCount === 4
    ) {
      throw new Error("simulated commit marker failure");
    }
    if (destination === manifestPath && ++targetMoveCount === 2) {
      throw new Error("simulated locked migration target");
    }
    return originalMove(source, destination, options);
  };
  try {
    await assert.rejects(
      manager.migrate({
        attachmentDirectory: ATTACHMENT_DIRECTORY,
        attachmentKey: "ATTACHMENT",
        files: [{ relativePath: "manifest.json", source: NEW_MANIFEST }],
        libraryID: 4,
        sourceSchemaVersion: 6,
        targetSchemaVersion: 7,
      }),
      (error: unknown) =>
        error instanceof FigureResultMigrationRollbackError &&
        String(error.migrationError).includes("commit marker failure") &&
        String(error.rollbackError).includes("locked migration target"),
    );

    const journal = JSON.parse(
      harness.io.readText(`${OPERATION_DIRECTORY}/manifest.json`) ?? "null",
    ) as MigrationBackupManifestV1;
    assert.equal(journal.state, "rollback-failed");
    assert.equal(harness.io.readText(manifestPath), NEW_MANIFEST);
    assert.equal(
      harness.io.readText(`${OPERATION_DIRECTORY}/before-0.json`),
      OLD_MANIFEST,
    );
    assert.equal(
      await IOUtils.exists(`${manifestPath}.part-${journal.operationID}`),
      false,
    );
  } finally {
    harness.restore();
  }
});

test("finishes cleanup on startup after committed-directory removal failed", async () => {
  const harness = installHarness();
  const manager = new FigureResultMigrationManager(BACKUP_ROOT);
  const manifestPath = `${ATTACHMENT_DIRECTORY}/manifest.json`;
  harness.io.writeText(manifestPath, OLD_MANIFEST);
  const originalRemove = IOUtils.remove.bind(IOUtils);
  let failCommittedCleanup = true;
  IOUtils.remove = async (path: string, options) => {
    if (path === OPERATION_DIRECTORY && failCommittedCleanup) {
      failCommittedCleanup = false;
      throw new Error("simulated backup directory lock");
    }
    return originalRemove(path, options);
  };
  try {
    await manager.migrate({
      attachmentDirectory: ATTACHMENT_DIRECTORY,
      attachmentKey: "ATTACHMENT",
      files: [{ relativePath: "manifest.json", source: NEW_MANIFEST }],
      libraryID: 4,
      sourceSchemaVersion: 6,
      targetSchemaVersion: 7,
    });
    assert.equal(harness.io.readText(manifestPath), NEW_MANIFEST);
    assert.equal(await IOUtils.exists(OPERATION_DIRECTORY), true);
    assert.equal(
      JSON.parse(
        harness.io.readText(`${OPERATION_DIRECTORY}/manifest.json`) ?? "null",
      ).state,
      "committed",
    );

    await manager.recoverAttachment(4, "ATTACHMENT", ATTACHMENT_DIRECTORY);
    assert.equal(harness.io.readText(manifestPath), NEW_MANIFEST);
    assert.equal(await IOUtils.exists(OPERATION_DIRECTORY), false);
  } finally {
    harness.restore();
  }
});

test("isolates an unknown target without overwriting it or deleting its backup", async () => {
  const harness = installHarness();
  const manager = new FigureResultMigrationManager(BACKUP_ROOT);
  seedRecoveryOperation(harness.io, "applying", "mixed");
  const external = '{"schemaVersion":7,"results":["external"]}';
  harness.io.writeText(`${ATTACHMENT_DIRECTORY}/manifest.json`, external);
  try {
    await assert.rejects(
      manager.recoverAttachment(4, "ATTACHMENT", ATTACHMENT_DIRECTORY),
      /outside the recorded before\/after hashes/,
    );

    assert.equal(
      harness.io.readText(`${ATTACHMENT_DIRECTORY}/manifest.json`),
      external,
    );
    assert.equal(await IOUtils.exists(OPERATION_DIRECTORY), true);
    assert.equal(
      harness.io.readText(`${OPERATION_DIRECTORY}/before-0.json`),
      OLD_MANIFEST,
    );
  } finally {
    harness.restore();
  }
});

test("removes only known journal-less preparation residue", async () => {
  const harness = installHarness();
  const manager = new FigureResultMigrationManager(BACKUP_ROOT);
  harness.io.writeText(`${OPERATION_DIRECTORY}/before-0.json`, OLD_MANIFEST);
  harness.io.writeText(
    `${OPERATION_DIRECTORY}/before-0.json.part-migration-fixture-orphan`,
    "partial backup",
  );
  try {
    await manager.recoverAttachment(4, "ATTACHMENT", ATTACHMENT_DIRECTORY);
    assert.equal(await IOUtils.exists(OPERATION_DIRECTORY), false);

    harness.io.writeText(
      `${OPERATION_DIRECTORY}/operator-notes.txt`,
      "unknown",
    );
    await assert.rejects(
      manager.recoverAttachment(4, "ATTACHMENT", ATTACHMENT_DIRECTORY),
      /unknown files and was isolated/,
    );
    assert.equal(await IOUtils.exists(OPERATION_DIRECTORY), true);
    assert.equal(
      harness.io.readText(`${OPERATION_DIRECTORY}/operator-notes.txt`),
      "unknown",
    );
  } finally {
    harness.restore();
  }
});

test("isolates a journal with an unknown state", async () => {
  const harness = installHarness();
  const manager = new FigureResultMigrationManager(BACKUP_ROOT);
  const journal = seedRecoveryOperation(harness.io, "applying", "mixed");
  harness.io.writeText(
    `${OPERATION_DIRECTORY}/manifest.json`,
    `${JSON.stringify({ ...journal, state: "future-state" })}\n`,
  );
  try {
    await assert.rejects(
      manager.recoverAttachment(4, "ATTACHMENT", ATTACHMENT_DIRECTORY),
      /manifest is invalid/,
    );
    assert.equal(await IOUtils.exists(OPERATION_DIRECTORY), true);
    assert.equal(
      harness.io.readText(`${ATTACHMENT_DIRECTORY}/manifest.json`),
      NEW_MANIFEST,
    );
  } finally {
    harness.restore();
  }
});

test("leaves targets untouched when backup creation is denied and cleans on restart", async () => {
  const harness = installHarness();
  const manager = new FigureResultMigrationManager(BACKUP_ROOT);
  const manifestPath = `${ATTACHMENT_DIRECTORY}/manifest.json`;
  harness.io.writeText(manifestPath, OLD_MANIFEST);
  const originalWrite = IOUtils.writeUTF8.bind(IOUtils);
  IOUtils.writeUTF8 = async (path: string, source: string) => {
    if (path.includes("/before-0.json.part-")) {
      throw new Error("simulated backup permission denied");
    }
    return originalWrite(path, source);
  };
  try {
    await assert.rejects(
      manager.migrate({
        attachmentDirectory: ATTACHMENT_DIRECTORY,
        attachmentKey: "ATTACHMENT",
        files: [{ relativePath: "manifest.json", source: NEW_MANIFEST }],
        libraryID: 4,
        sourceSchemaVersion: 6,
        targetSchemaVersion: 7,
      }),
      /backup permission denied/,
    );
    assert.equal(harness.io.readText(manifestPath), OLD_MANIFEST);
    assert.equal(await IOUtils.exists(OPERATION_DIRECTORY), true);

    IOUtils.writeUTF8 = originalWrite;
    await manager.recoverAttachment(4, "ATTACHMENT", ATTACHMENT_DIRECTORY);
    assert.equal(harness.io.readText(manifestPath), OLD_MANIFEST);
    assert.equal(await IOUtils.exists(OPERATION_DIRECTORY), false);
  } finally {
    harness.restore();
  }
});

test("restores the original target after a read-only apply failure", async () => {
  const harness = installHarness();
  const manager = new FigureResultMigrationManager(BACKUP_ROOT);
  const manifestPath = `${ATTACHMENT_DIRECTORY}/manifest.json`;
  harness.io.writeText(manifestPath, OLD_MANIFEST);
  const originalWrite = IOUtils.writeUTF8.bind(IOUtils);
  IOUtils.writeUTF8 = async (path: string, source: string) => {
    if (path.startsWith(`${manifestPath}.part-`)) {
      throw new Error("simulated read-only migration target");
    }
    return originalWrite(path, source);
  };
  try {
    await assert.rejects(
      manager.migrate({
        attachmentDirectory: ATTACHMENT_DIRECTORY,
        attachmentKey: "ATTACHMENT",
        files: [{ relativePath: "manifest.json", source: NEW_MANIFEST }],
        libraryID: 4,
        sourceSchemaVersion: 6,
        targetSchemaVersion: 7,
      }),
      /read-only migration target/,
    );
    assert.equal(harness.io.readText(manifestPath), OLD_MANIFEST);
    assert.equal(await IOUtils.exists(OPERATION_DIRECTORY), false);
    assert.equal(
      (await IOUtils.getChildren(ATTACHMENT_DIRECTORY)).some((path) =>
        path.includes(".part-"),
      ),
      false,
    );
  } finally {
    harness.restore();
  }
});

test("startup recovery isolates one corrupt attachment and continues with the next", async () => {
  const harness = installHarness();
  const store = new FigureResultStore();
  const badKey = "A_BAD";
  const goodKey = "B_GOOD";
  const badAttachmentDirectory = `/data/formula-forge/results/4/${badKey}`;
  const goodAttachmentDirectory = `/data/formula-forge/results/4/${goodKey}`;
  const badOperationDirectory = `${BACKUP_ROOT}/4/${badKey}`;
  const goodOperationDirectory = `${BACKUP_ROOT}/4/${goodKey}`;
  seedRecoveryOperation(harness.io, "applying", "mixed", {
    attachmentDirectory: badAttachmentDirectory,
    attachmentKey: badKey,
    operationDirectory: badOperationDirectory,
  });
  const external = '{"schemaVersion":7,"results":["unknown"]}';
  harness.io.writeText(`${badAttachmentDirectory}/manifest.json`, external);
  seedRecoveryOperation(harness.io, "applying", "mixed", {
    attachmentDirectory: goodAttachmentDirectory,
    attachmentKey: goodKey,
    operationDirectory: goodOperationDirectory,
  });
  try {
    await store.recoverPendingMigrations();

    assert.equal(
      harness.io.readText(`${badAttachmentDirectory}/manifest.json`),
      external,
    );
    assert.equal(await IOUtils.exists(badOperationDirectory), true);
    assert.equal(
      harness.io.readText(`${goodAttachmentDirectory}/manifest.json`),
      OLD_MANIFEST,
    );
    assert.equal(await IOUtils.exists(goodOperationDirectory), false);
    assert.equal(harness.loggedErrors.length, 1);
    assert.match(
      harness.loggedErrors[0].message,
      /outside the recorded before\/after hashes/,
    );
  } finally {
    harness.restore();
  }
});

test("rejects Win32 device names, streams and normalized path escapes", async () => {
  const unsafePaths = [
    "C:/escape.json",
    "../escape.json",
    "formula-cases/NUL.json",
    "formula-cases/com1.json",
    "formula-cases/COM¹.json",
    "formula-cases/conout$.json",
    "formula-cases/name.json:stream.json",
    "formula-cases/trailing./result.json",
    "formula-cases/trailing /result.json",
    "formula-cases/control\u0001.json",
    "formula-cases\\result.json",
  ];
  for (const relativePath of unsafePaths) {
    const harness = installHarness();
    const manager = new FigureResultMigrationManager(BACKUP_ROOT);
    try {
      await assert.rejects(
        manager.migrate({
          attachmentDirectory: ATTACHMENT_DIRECTORY,
          attachmentKey: "ATTACHMENT",
          files: [{ relativePath, source: NEW_CASE }],
          libraryID: 4,
          sourceSchemaVersion: 6,
          targetSchemaVersion: 7,
        }),
        /Unsafe migration path/,
        relativePath,
      );
      assert.equal(await IOUtils.exists(OPERATION_DIRECTORY), false);
    } finally {
      harness.restore();
    }
  }
});

test("rejects duplicate outputs before creating a backup operation", async () => {
  const harness = installHarness();
  const manager = new FigureResultMigrationManager(BACKUP_ROOT);
  try {
    await assert.rejects(
      manager.migrate({
        attachmentDirectory: ATTACHMENT_DIRECTORY,
        attachmentKey: "ATTACHMENT",
        files: [
          { relativePath: "manifest.json", source: OLD_MANIFEST },
          { relativePath: "manifest.json", source: NEW_MANIFEST },
        ],
        libraryID: 4,
        sourceSchemaVersion: 6,
        targetSchemaVersion: 7,
      }),
      /Duplicate migration path/,
    );
    assert.equal(await IOUtils.exists(OPERATION_DIRECTORY), false);
  } finally {
    harness.restore();
  }
});

function installHarness() {
  const io = installMemoryIO();
  const previousZotero = globalThis.Zotero;
  const loggedErrors: Error[] = [];
  globalThis.Zotero = {
    DataDirectory: { dir: "/data" },
    logError: (error: Error) => loggedErrors.push(error),
  } as unknown as typeof Zotero;
  return {
    io,
    item: {
      key: "ATTACHMENT",
      libraryID: 4,
      version: 1,
    } as Zotero.Item,
    loggedErrors,
    restore: () => {
      io.restore();
      globalThis.Zotero = previousZotero;
    },
  };
}

function seedRecoveryOperation(
  io: ReturnType<typeof installMemoryIO>,
  state: MigrationBackupState,
  targets: "after" | "before" | "mixed",
  options: {
    attachmentDirectory?: string;
    attachmentKey?: string;
    libraryID?: number;
    operationDirectory?: string;
  } = {},
): MigrationBackupManifestV1 {
  const attachmentDirectory =
    options.attachmentDirectory ?? ATTACHMENT_DIRECTORY;
  const attachmentKey = options.attachmentKey ?? "ATTACHMENT";
  const libraryID = options.libraryID ?? 4;
  const operationDirectory =
    options.operationDirectory ??
    `${BACKUP_ROOT}/${libraryID}/${attachmentKey}`;
  const operationID = `migration-fixture-${state}`;
  const now = "2026-08-28T00:00:00.000Z";
  const journal: MigrationBackupManifestV1 = {
    attachmentKey,
    createdAt: now,
    files: [
      {
        afterSha256: sha256(NEW_MANIFEST),
        backupFile: "before-0.json",
        beforeSha256: sha256(OLD_MANIFEST),
        existedBefore: true,
        relativePath: "manifest.json",
      },
      {
        afterSha256: sha256(NEW_CASE),
        existedBefore: false,
        relativePath: "formula-cases/result-1.json",
      },
    ],
    libraryID,
    operationID,
    schemaVersion: 1,
    sourceSchemaVersion: 6,
    state,
    targetSchemaVersion: 7,
    updatedAt: now,
  };
  io.writeText(
    `${operationDirectory}/manifest.json`,
    `${JSON.stringify(journal)}\n`,
  );
  io.writeText(`${operationDirectory}/before-0.json`, OLD_MANIFEST);
  io.writeText(
    `${operationDirectory}/manifest.json.part-${operationID}`,
    "stale journal part",
  );
  io.writeText(
    `${attachmentDirectory}/manifest.json.part-${operationID}`,
    "stale manifest part",
  );
  io.writeText(
    `${attachmentDirectory}/formula-cases/result-1.json.part-${operationID}`,
    "stale case part",
  );
  io.writeText(
    `${attachmentDirectory}/manifest.json`,
    targets === "before" ? OLD_MANIFEST : NEW_MANIFEST,
  );
  if (targets === "after") {
    io.writeText(
      `${attachmentDirectory}/formula-cases/result-1.json`,
      NEW_CASE,
    );
  }
  return journal;
}

function sha256(source: string): string {
  return createHash("sha256").update(source).digest("hex");
}

function readFixture(name: string): string {
  return readFileSync(getFixturePath(name, "manifest.json"), "utf8");
}

function getFixturePath(name: string, ...parts: string[]): string {
  return resolve(
    "tests",
    "fixtures",
    "figure-result-migrations",
    name,
    ...parts,
  );
}

function getFixtureImageTargetPath(): string {
  return `${ATTACHMENT_DIRECTORY}/images/${FIXTURE_RESULT_ID}.png`;
}

function seedFixture(
  io: ReturnType<typeof installMemoryIO>,
  name: string,
): void {
  io.writeText(`${ATTACHMENT_DIRECTORY}/manifest.json`, readFixture(name));
  io.writeBytes(
    getFixtureImageTargetPath(),
    Uint8Array.from(
      readFileSync(getFixturePath(name, "images", `${FIXTURE_RESULT_ID}.png`)),
    ),
  );
  const casePath = getFixturePath(
    name,
    "formula-cases",
    `${FIXTURE_RESULT_ID}.json`,
  );
  if (existsSync(casePath)) {
    io.writeText(
      `${ATTACHMENT_DIRECTORY}/formula-cases/${FIXTURE_RESULT_ID}.json`,
      readFileSync(casePath, "utf8"),
    );
  }
}
