import { assertFigureResultAttachmentIdentity } from "./figureResultAttachmentLocks";

export const MIGRATION_BACKUP_MANIFEST_SCHEMA_VERSION = 1;

export type MigrationBackupState =
  | "prepared"
  | "applying"
  | "verifying"
  | "committed"
  | "rollback-needed"
  | "rollback-failed";

export interface MigrationBackupFileV1 {
  afterSha256: string;
  backupFile?: string;
  beforeSha256?: string;
  existedBefore: boolean;
  relativePath: string;
}

/** Internal crash-recovery contract; this does not change result schema v7. */
export interface MigrationBackupManifestV1 {
  attachmentKey: string;
  createdAt: string;
  files: MigrationBackupFileV1[];
  libraryID: number;
  operationID: string;
  schemaVersion: 1;
  sourceSchemaVersion: number;
  state: MigrationBackupState;
  targetSchemaVersion: number;
  updatedAt: string;
}

export interface MigrationFileWrite {
  relativePath: string;
  source: string;
}

export interface FigureResultMigrationRequest {
  attachmentDirectory: string;
  attachmentKey: string;
  files: readonly MigrationFileWrite[];
  libraryID: number;
  sourceSchemaVersion: number;
  targetSchemaVersion: number;
}

export class FigureResultMigrationRollbackError extends Error {
  constructor(
    public readonly migrationError: unknown,
    public readonly rollbackError: unknown,
  ) {
    super("Figure result migration failed and rollback did not complete");
    this.name = "FigureResultMigrationRollbackError";
  }
}

export class FigureResultMigrationManager {
  constructor(private readonly backupRoot: string) {}

  public async recoverAttachment(
    libraryID: number,
    attachmentKey: string,
    attachmentDirectory: string,
  ): Promise<void> {
    assertFigureResultAttachmentIdentity(libraryID, attachmentKey);
    const directory = this.getOperationDirectory(libraryID, attachmentKey);
    if (!(await IOUtils.exists(directory))) return;
    const journal = await this.readJournal(directory);
    if (!journal) {
      await this.removeOrphanedPreparedDirectory(directory);
      return;
    }
    assertJournalOwner(journal, libraryID, attachmentKey);
    if (journal.state === "committed") {
      // The committed journal is written only after after-hash verification.
      // Targets may legitimately change before Windows releases the backup
      // directory. Even locked temporary residue is cleanup-only here and
      // must never block access to, or roll back, the verified attachment.
      try {
        await this.removeKnownTemporaryFiles(
          directory,
          attachmentDirectory,
          journal,
        );
      } catch (error) {
        logRecoveryCleanupError(error);
      }
      await this.removeCommittedOperationDirectory(directory);
      return;
    }
    await this.removeKnownTemporaryFiles(
      directory,
      attachmentDirectory,
      journal,
    );
    const state = await this.inspectTargets(attachmentDirectory, journal.files);
    if (state === "unknown") {
      throw new Error(
        "Migration targets contain data outside the recorded before/after hashes",
      );
    }
    if (state === "after") {
      try {
        await this.updateJournal(directory, journal, "committed");
      } catch (markerError) {
        try {
          await this.removeOperationDirectory(directory);
          return;
        } catch (cleanupError) {
          throw new Error(
            `Migration recovery could neither record commit nor remove its backup: ${toSafeErrorMessage(cleanupError)}`,
            { cause: markerError },
          );
        }
      }
      await this.removeCommittedOperationDirectory(directory);
      return;
    }
    if (state === "before") {
      // Rollback may have completed before backup cleanup. Rewriting these
      // hash-confirmed files again can fail on Windows sharing/read-only state.
      await this.removeOperationDirectory(directory);
      return;
    }
    await this.rollback(directory, attachmentDirectory, journal);
    await this.removeOperationDirectory(directory);
  }

  public async migrate(request: FigureResultMigrationRequest): Promise<void> {
    const {
      attachmentDirectory,
      attachmentKey,
      libraryID,
      sourceSchemaVersion,
      targetSchemaVersion,
    } = request;
    assertFigureResultAttachmentIdentity(libraryID, attachmentKey);
    if (
      !Number.isInteger(sourceSchemaVersion) ||
      !Number.isInteger(targetSchemaVersion) ||
      sourceSchemaVersion >= targetSchemaVersion
    ) {
      throw new Error("Figure result migration schema range is invalid");
    }
    const files = normalizeWrites(request.files);
    if (!files.length) return;
    await this.recoverAttachment(libraryID, attachmentKey, attachmentDirectory);

    const operationID = createOperationID();
    const directory = this.getOperationDirectory(libraryID, attachmentKey);
    await IOUtils.makeDirectory(directory, {
      createAncestors: true,
      ignoreExisting: true,
    });
    const now = new Date().toISOString();
    const records: MigrationBackupFileV1[] = [];
    for (const [index, file] of files.entries()) {
      const target = resolveRelativePath(
        attachmentDirectory,
        file.relativePath,
      );
      const existedBefore = await IOUtils.exists(target);
      const before = existedBefore ? await IOUtils.readUTF8(target) : undefined;
      const backupFile = existedBefore ? `before-${index}.json` : undefined;
      if (backupFile && before !== undefined) {
        await writeAtomic(
          directory,
          PathUtils.join(directory, backupFile),
          before,
        );
      }
      records.push({
        afterSha256: await sha256Text(file.source),
        ...(backupFile === undefined ? {} : { backupFile }),
        ...(before === undefined
          ? {}
          : { beforeSha256: await sha256Text(before) }),
        existedBefore,
        relativePath: file.relativePath,
      });
    }
    let journal: MigrationBackupManifestV1 = {
      attachmentKey,
      createdAt: now,
      files: records,
      libraryID,
      operationID,
      schemaVersion: MIGRATION_BACKUP_MANIFEST_SCHEMA_VERSION,
      sourceSchemaVersion,
      state: "prepared",
      targetSchemaVersion,
      updatedAt: now,
    };
    await this.writeJournal(directory, journal);

    try {
      journal = await this.updateJournal(directory, journal, "applying");
      for (const file of files) {
        const target = resolveRelativePath(
          attachmentDirectory,
          file.relativePath,
        );
        await writeAtomic(
          getRelativeParent(attachmentDirectory, file.relativePath),
          target,
          file.source,
          operationID,
        );
      }
      journal = await this.updateJournal(directory, journal, "verifying");
      if (
        (await this.inspectTargets(attachmentDirectory, records)) !== "after"
      ) {
        throw new Error("Figure result migration verification failed");
      }
      await this.updateJournal(directory, journal, "committed");
      await this.removeCommittedOperationDirectory(directory);
    } catch (error) {
      try {
        journal = await this.updateJournal(
          directory,
          journal,
          "rollback-needed",
        );
        await this.rollback(directory, attachmentDirectory, journal);
        await this.removeOperationDirectory(directory);
      } catch (rollbackError) {
        try {
          await this.updateJournal(directory, journal, "rollback-failed");
        } catch {
          // Keep every available backup even if the final journal update fails.
        }
        throw new FigureResultMigrationRollbackError(error, rollbackError);
      }
      throw error;
    }
  }

  private async rollback(
    directory: string,
    attachmentDirectory: string,
    journal: MigrationBackupManifestV1,
  ): Promise<void> {
    const states = await Promise.all(
      journal.files.map((file) =>
        this.inspectTarget(attachmentDirectory, file),
      ),
    );
    if (states.includes("unknown")) {
      throw new Error(
        "Migration rollback refused to overwrite an unknown target state",
      );
    }
    for (const [index, file] of journal.files.entries()) {
      if (states[index] === "before" || states[index] === "both") continue;
      const target = resolveRelativePath(
        attachmentDirectory,
        file.relativePath,
      );
      if (!file.existedBefore) {
        await IOUtils.remove(target, { ignoreAbsent: true });
        continue;
      }
      if (!file.backupFile || !file.beforeSha256) {
        throw new Error("Migration backup is incomplete");
      }
      const source = await IOUtils.readUTF8(
        PathUtils.join(directory, file.backupFile),
      );
      if ((await sha256Text(source)) !== file.beforeSha256) {
        throw new Error("Migration backup hash does not match its journal");
      }
      await writeAtomic(
        getRelativeParent(attachmentDirectory, file.relativePath),
        target,
        source,
        journal.operationID,
      );
    }
    if (
      (await this.inspectTargets(attachmentDirectory, journal.files)) !==
      "before"
    ) {
      throw new Error("Migration rollback verification failed");
    }
  }

  private async inspectTargets(
    attachmentDirectory: string,
    files: readonly MigrationBackupFileV1[],
  ): Promise<"before" | "after" | "mixed" | "unknown"> {
    let before = 0;
    let after = 0;
    let unknown = 0;
    for (const file of files) {
      const state = await this.inspectTarget(attachmentDirectory, file);
      if (state === "before" || state === "both") before += 1;
      if (state === "after" || state === "both") after += 1;
      if (state === "unknown") unknown += 1;
    }
    if (unknown) return "unknown";
    if (after === files.length) return "after";
    if (before === files.length) return "before";
    return "mixed";
  }

  private async inspectTarget(
    attachmentDirectory: string,
    file: MigrationBackupFileV1,
  ): Promise<"after" | "before" | "both" | "unknown"> {
    const target = resolveRelativePath(attachmentDirectory, file.relativePath);
    if (!(await IOUtils.exists(target))) {
      return file.existedBefore ? "unknown" : "before";
    }
    const hash = await sha256Text(await IOUtils.readUTF8(target));
    const matchesAfter = hash === file.afterSha256;
    const matchesBefore = file.existedBefore && hash === file.beforeSha256;
    if (matchesAfter && matchesBefore) return "both";
    if (matchesAfter) return "after";
    if (matchesBefore) return "before";
    return "unknown";
  }

  private getOperationDirectory(
    libraryID: number,
    attachmentKey: string,
  ): string {
    return PathUtils.join(this.backupRoot, String(libraryID), attachmentKey);
  }

  private async readJournal(
    directory: string,
  ): Promise<MigrationBackupManifestV1 | undefined> {
    const path = PathUtils.join(directory, "manifest.json");
    if (!(await IOUtils.exists(path))) return undefined;
    return decodeJournal(await IOUtils.readUTF8(path));
  }

  private writeJournal(
    directory: string,
    journal: MigrationBackupManifestV1,
  ): Promise<void> {
    return writeAtomic(
      directory,
      PathUtils.join(directory, "manifest.json"),
      `${JSON.stringify(journal, null, 2)}\n`,
      journal.operationID,
    );
  }

  private async updateJournal(
    directory: string,
    journal: MigrationBackupManifestV1,
    state: MigrationBackupState,
  ): Promise<MigrationBackupManifestV1> {
    const updated = { ...journal, state, updatedAt: new Date().toISOString() };
    await this.writeJournal(directory, updated);
    return updated;
  }

  private async removeKnownTemporaryFiles(
    directory: string,
    attachmentDirectory: string,
    journal: MigrationBackupManifestV1,
  ): Promise<void> {
    await IOUtils.remove(
      PathUtils.join(directory, `manifest.json.part-${journal.operationID}`),
      { ignoreAbsent: true },
    );
    for (const file of journal.files) {
      const target = resolveRelativePath(
        attachmentDirectory,
        file.relativePath,
      );
      await IOUtils.remove(`${target}.part-${journal.operationID}`, {
        ignoreAbsent: true,
      });
    }
  }

  private async removeOperationDirectory(directory: string): Promise<void> {
    await IOUtils.remove(directory, { ignoreAbsent: true, recursive: true });
  }

  /**
   * Target writes never begin before the first journal move. Therefore an
   * operation directory with no journal can only contain pre-apply backups or
   * their temporary files. Unknown content is not guessed at or deleted.
   */
  private async removeOrphanedPreparedDirectory(
    directory: string,
  ): Promise<void> {
    const children = await IOUtils.getChildren(directory);
    const safe = children.every((child) => {
      const name = PathUtils.filename(child);
      return (
        /^before-[0-9]+\.json$/.test(name) ||
        /^(?:before-[0-9]+|manifest)\.json\.part-migration-[A-Za-z0-9-]+$/.test(
          name,
        )
      );
    });
    if (!safe) {
      throw new Error(
        "Journal-less migration backup contains unknown files and was isolated",
      );
    }
    await this.removeOperationDirectory(directory);
  }

  private async removeCommittedOperationDirectory(
    directory: string,
  ): Promise<void> {
    try {
      await this.removeOperationDirectory(directory);
    } catch (error) {
      logRecoveryCleanupError(error);
    }
  }
}

function normalizeWrites(
  files: readonly MigrationFileWrite[],
): MigrationFileWrite[] {
  const normalized = new Map<string, MigrationFileWrite>();
  for (const file of files) {
    assertRelativeJSONPath(file.relativePath);
    if (typeof file.source !== "string") {
      throw new Error("Migration output must be text");
    }
    if (normalized.has(file.relativePath)) {
      throw new Error(`Duplicate migration path: ${file.relativePath}`);
    }
    normalized.set(file.relativePath, { ...file });
  }
  return [...normalized.values()].sort((left, right) =>
    left.relativePath.localeCompare(right.relativePath),
  );
}

function assertRelativeJSONPath(relativePath: string): void {
  const parts = relativePath.split("/");
  if (
    !relativePath.endsWith(".json") ||
    relativePath.startsWith("/") ||
    relativePath.includes("\\") ||
    parts.some(isUnsafeWindowsPathComponent)
  ) {
    throw new Error(`Unsafe migration path: ${relativePath}`);
  }
}

/**
 * Migration targets are persisted on Windows even when tests run under a
 * POSIX-like path shim. Reject Win32 alternate streams, device aliases and
 * names that Win32 silently normalizes before joining anything to the result
 * directory.
 */
function isUnsafeWindowsPathComponent(part: string): boolean {
  if (!part || part === "." || part === "..") return true;
  if (
    [...part].some((character) => (character.codePointAt(0) ?? 0) <= 0x1f) ||
    /[<>:"|?*]/.test(part) ||
    /[ .]$/.test(part)
  ) {
    return true;
  }
  const basename = part.split(".", 1)[0];
  return /^(?:con|prn|aux|nul|clock\$|conin\$|conout\$|com[1-9¹²³]|lpt[1-9¹²³])$/i.test(
    basename,
  );
}

function resolveRelativePath(root: string, relativePath: string): string {
  assertRelativeJSONPath(relativePath);
  return PathUtils.join(root, ...relativePath.split("/"));
}

function getRelativeParent(root: string, relativePath: string): string {
  const parts = relativePath.split("/");
  parts.pop();
  return parts.length ? PathUtils.join(root, ...parts) : root;
}

async function writeAtomic(
  directory: string,
  path: string,
  source: string,
  operationID = createOperationID(),
): Promise<void> {
  await IOUtils.makeDirectory(directory, {
    createAncestors: true,
    ignoreExisting: true,
  });
  const temporaryPath = `${path}.part-${operationID}`;
  try {
    await IOUtils.writeUTF8(temporaryPath, source);
    await IOUtils.move(temporaryPath, path, { noOverwrite: false });
  } finally {
    await IOUtils.remove(temporaryPath, { ignoreAbsent: true });
  }
}

function decodeJournal(source: string): MigrationBackupManifestV1 {
  const value = JSON.parse(source) as Partial<MigrationBackupManifestV1>;
  if (
    value.schemaVersion !== MIGRATION_BACKUP_MANIFEST_SCHEMA_VERSION ||
    !Number.isInteger(value.libraryID) ||
    typeof value.attachmentKey !== "string" ||
    !isOperationID(value.operationID) ||
    !Array.isArray(value.files) ||
    !isState(value.state) ||
    !Number.isInteger(value.sourceSchemaVersion) ||
    !Number.isInteger(value.targetSchemaVersion)
  ) {
    throw new Error("Migration backup manifest is invalid");
  }
  const paths = new Set<string>();
  const backups = new Set<string>();
  for (const file of value.files) {
    if (
      !file ||
      typeof file.relativePath !== "string" ||
      typeof file.existedBefore !== "boolean" ||
      !isHash(file.afterSha256) ||
      (file.beforeSha256 !== undefined && !isHash(file.beforeSha256)) ||
      (file.backupFile !== undefined &&
        !/^before-[0-9]+\.json$/.test(file.backupFile)) ||
      (file.existedBefore && (!file.backupFile || !file.beforeSha256)) ||
      (!file.existedBefore &&
        (file.backupFile !== undefined || file.beforeSha256 !== undefined))
    ) {
      throw new Error("Migration backup file entry is invalid");
    }
    assertRelativeJSONPath(file.relativePath);
    if (paths.has(file.relativePath)) {
      throw new Error("Migration backup contains duplicate target paths");
    }
    paths.add(file.relativePath);
    if (file.backupFile) {
      if (backups.has(file.backupFile)) {
        throw new Error("Migration backup reuses a backup payload");
      }
      backups.add(file.backupFile);
    }
  }
  return value as MigrationBackupManifestV1;
}

function assertJournalOwner(
  journal: MigrationBackupManifestV1,
  libraryID: number,
  attachmentKey: string,
): void {
  if (
    journal.libraryID !== libraryID ||
    journal.attachmentKey !== attachmentKey
  ) {
    throw new Error("Migration backup owner does not match attachment");
  }
}

function isState(value: unknown): value is MigrationBackupState {
  return [
    "prepared",
    "applying",
    "verifying",
    "committed",
    "rollback-needed",
    "rollback-failed",
  ].includes(String(value));
}

function isHash(value: unknown): value is string {
  return typeof value === "string" && /^[a-f0-9]{64}$/.test(value);
}

function isOperationID(value: unknown): value is string {
  return (
    typeof value === "string" &&
    value.length <= 128 &&
    /^migration-[A-Za-z0-9]+(?:-[A-Za-z0-9]+)*$/.test(value)
  );
}

async function sha256Text(source: string): Promise<string> {
  const cryptoObject = globalThis.crypto;
  if (!cryptoObject?.subtle) throw new Error("SHA-256 is unavailable");
  const digest = await cryptoObject.subtle.digest(
    "SHA-256",
    new TextEncoder().encode(source),
  );
  return [...new Uint8Array(digest)]
    .map((byte) => byte.toString(16).padStart(2, "0"))
    .join("");
}

function createOperationID(): string {
  return `migration-${Date.now().toString(36)}-${Math.random()
    .toString(36)
    .slice(2, 12)}`;
}

function logRecoveryCleanupError(error: unknown): void {
  try {
    Zotero.logError(error instanceof Error ? error : new Error(String(error)));
  } catch {
    // Hash-confirmed commits remain usable when cleanup logging is unavailable.
  }
}

function toSafeErrorMessage(error: unknown): string {
  return error instanceof Error ? error.name : "unknown error";
}
