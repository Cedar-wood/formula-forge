import { FORMULA_FORGE_DATA_DIRECTORY } from "../../utils/persistenceNamespace";
import { KeyedAsyncMutex } from "../concurrency/keyedAsyncMutex";

export const FIGURE_RESULT_RESULTS_DIRECTORY_NAME = "results";
export const FIGURE_RESULT_RECYCLE_DIRECTORY_NAME = "recycle";
export const FIGURE_RESULT_MIGRATION_BACKUP_DIRECTORY_NAME =
  "migration-backups";

const attachmentLocks = new KeyedAsyncMutex<string>();
const attachmentOperationLeases = new KeyedAsyncMutex<string>();
const recycleOperationLocks = new KeyedAsyncMutex<string>();
const ATTACHMENT_KEY_PATTERN = /^[A-Za-z0-9_-]+$/;
const OPERATION_ID_PATTERN = /^[A-Za-z0-9][A-Za-z0-9_-]{0,127}$/;

/** Returns Formula Forge's private persistent-data root. */
export function getFigureResultDataDirectory(
  zoteroDataDirectory = Zotero.DataDirectory.dir,
): string {
  return PathUtils.join(zoteroDataDirectory, FORMULA_FORGE_DATA_DIRECTORY);
}

/** Returns the root containing the per-library result directories. */
export function getFigureResultResultsDirectory(
  zoteroDataDirectory = Zotero.DataDirectory.dir,
): string {
  return PathUtils.join(
    getFigureResultDataDirectory(zoteroDataDirectory),
    FIGURE_RESULT_RESULTS_DIRECTORY_NAME,
  );
}

/** Returns Formula Forge's recycle-bin root. */
export function getFigureResultRecycleDirectory(
  zoteroDataDirectory = Zotero.DataDirectory.dir,
): string {
  return PathUtils.join(
    getFigureResultDataDirectory(zoteroDataDirectory),
    FIGURE_RESULT_RECYCLE_DIRECTORY_NAME,
  );
}

/** Returns the isolated journal/backup root used only by schema migrations. */
export function getFigureResultMigrationBackupDirectory(
  zoteroDataDirectory = Zotero.DataDirectory.dir,
): string {
  return PathUtils.join(
    getFigureResultDataDirectory(zoteroDataDirectory),
    FIGURE_RESULT_MIGRATION_BACKUP_DIRECTORY_NAME,
  );
}

/**
 * Resolves one attachment directory after validating every user/data-derived
 * path segment. Keeping this in the lock module guarantees that the store and
 * maintenance service use exactly the same mutex key.
 */
export function getFigureResultAttachmentDirectory(
  libraryID: number,
  attachmentKey: string,
  zoteroDataDirectory = Zotero.DataDirectory.dir,
): string {
  assertFigureResultAttachmentIdentity(libraryID, attachmentKey);
  return PathUtils.join(
    getFigureResultResultsDirectory(zoteroDataDirectory),
    String(libraryID),
    attachmentKey,
  );
}

export function assertFigureResultAttachmentIdentity(
  libraryID: number,
  attachmentKey: string,
): void {
  if (!Number.isInteger(libraryID) || libraryID < 0) {
    throw new Error("Figure result item has an invalid library ID");
  }
  if (!ATTACHMENT_KEY_PATTERN.test(attachmentKey)) {
    throw new Error("Figure result item has an invalid attachment key");
  }
}

/** Serializes all reads/writes/moves concerning one attachment directory. */
export function acquireFigureResultAttachmentLock(
  libraryID: number,
  attachmentKey: string,
  signal?: AbortSignal,
  zoteroDataDirectory = Zotero.DataDirectory.dir,
): Promise<() => void> {
  return attachmentLocks.acquire(
    getFigureResultAttachmentDirectory(
      libraryID,
      attachmentKey,
      zoteroDataDirectory,
    ),
    signal,
  );
}

/**
 * Serializes whole-attachment operations such as analysis and recycle moves.
 * Callers that also need the storage lock must acquire this lease first.
 */
export function acquireFigureResultAttachmentOperationLease(
  libraryID: number,
  attachmentKey: string,
  signal?: AbortSignal,
  zoteroDataDirectory = Zotero.DataDirectory.dir,
): Promise<() => void> {
  return attachmentOperationLeases.acquire(
    getFigureResultAttachmentDirectory(
      libraryID,
      attachmentKey,
      zoteroDataDirectory,
    ),
    signal,
  );
}

/** Serializes restore/purge work for one recycle operation. */
export function acquireFigureResultRecycleOperationLock(
  operationID: string,
  signal?: AbortSignal,
  zoteroDataDirectory = Zotero.DataDirectory.dir,
): Promise<() => void> {
  assertFigureResultRecycleOperationID(operationID);
  return recycleOperationLocks.acquire(
    PathUtils.join(
      getFigureResultRecycleDirectory(zoteroDataDirectory),
      operationID,
    ),
    signal,
  );
}

export function assertFigureResultRecycleOperationID(
  operationID: string,
): void {
  if (!OPERATION_ID_PATTERN.test(operationID)) {
    throw new Error("Figure result recycle operation has an invalid ID");
  }
}
