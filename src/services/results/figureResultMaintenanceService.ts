import {
  FIGURE_RESULT_RECYCLE_BATCH_SCHEMA_VERSION,
  FIGURE_RESULT_RECYCLE_RESULT_LIMIT,
  FIGURE_RESULT_RECYCLE_SCHEMA_VERSION,
  type AttachmentMaintenanceTarget,
  type AttachmentRecyclePlan,
  type AttachmentRecyclePreview,
  type CleanupReport,
  type FigureResultMaintenanceTarget,
  type MaintenanceFailure,
  type RecycleBinInventory,
  type RecycleAttachmentGroupV2,
  type RecycleOperationManifest,
  type RecycleOperationManifestV1,
  type RecycleOperationManifestV2,
  type RecycleOperationInventory,
  type RecycleResultEntryV2,
  type ResultRecycleCommitFailure,
  type ResultRecycleCommitReport,
  type ResultRecyclePlan,
  type ResultRecycleTarget,
  type RestoreReport,
  type StorageAttachmentInventory,
  type StorageDiagnostic,
  type StorageDocumentInventory,
  type StorageInventory,
  type StorageLibraryInventory,
  type StorageMaintenanceCandidate,
  type StorageMaintenanceCandidateKind,
  type StorageUsageSummary,
} from "../../domain/figureResultMaintenance";
import { throwIfAborted } from "../../utils/cancellation";
import {
  decodeFormulaCase,
  FormulaCaseParseError,
} from "../formula/cases/formulaCaseCodec";
import { isFormulaCaseHumanApproved } from "../../domain/formulaCases";
import {
  acquireFigureResultAttachmentLock,
  acquireFigureResultAttachmentOperationLease,
  acquireFigureResultRecycleOperationLock,
  assertFigureResultAttachmentIdentity,
  assertFigureResultRecycleOperationID,
  getFigureResultAttachmentDirectory,
  getFigureResultDataDirectory,
  getFigureResultRecycleDirectory,
  getFigureResultResultsDirectory,
} from "./figureResultAttachmentLocks";
import {
  decodeFigureResultManifest,
  FigureResultManifestParseError,
  serializeFigureResultManifest,
  type FigureResultManifest,
} from "./figureResultManifestCodec";

export { FIGURE_RESULT_RECYCLE_SCHEMA_VERSION } from "../../domain/figureResultMaintenance";
export type {
  AttachmentMaintenanceTarget,
  AttachmentRecyclePlan,
  AttachmentRecyclePreview,
  CleanupReport,
  DocumentMaintenanceTarget,
  FigureResultMaintenanceTarget,
  MaintenanceFailure,
  RecycleBinInventory,
  RecycleAttachmentGroupV2,
  RecycleOperationManifest,
  RecycleOperationManifestV1,
  RecycleOperationManifestV2,
  RecycleOperationInventory,
  RecycleResultEntryV2,
  ResultRecycleCommitFailure,
  ResultRecycleCommitReport,
  ResultRecyclePlan,
  ResultRecycleTarget,
  RestoreConflict,
  RestoreReport,
  StorageAttachmentInventory,
  StorageDiagnostic,
  StorageDiagnosticKind,
  StorageDocumentInventory,
  StorageInventory,
  StorageLibraryInventory,
  StorageMaintenanceCandidate,
  StorageMaintenanceCandidateKind,
  StorageUsageSummary,
} from "../../domain/figureResultMaintenance";

export const FIGURE_RESULT_RECYCLE_RETENTION_MS = 30 * 24 * 60 * 60 * 1_000;
export const FIGURE_RESULT_STALE_TEMPORARY_AGE_MS = 24 * 60 * 60 * 1_000;
export const FIGURE_RESULT_MAINTENANCE_SCAN_CONCURRENCY = 4;

const RESULT_ID_PATTERN = /^[a-z0-9][a-z0-9-]{0,127}$/;
const TEMPORARY_FILE_PATTERN = /\.part-[A-Za-z0-9_-]+$/;

export interface FigureResultAttachmentInfo {
  attachmentKey: string;
  attachmentTitle: string;
  documentItemKey: string;
  documentTitle: string;
  libraryID: number;
}

export interface FigureResultMaintenanceServiceOptions {
  createOperationID?: () => string;
  getAttachment?: (
    libraryID: number,
    attachmentKey: string,
  ) => Promise<FigureResultAttachmentInfo | undefined>;
  isPathSafe?: (path: string) => boolean | Promise<boolean>;
  now?: () => number;
  onAttachmentChange?: (target: AttachmentMaintenanceTarget) => void;
  reveal?: (path: string) => void | Promise<void>;
  scanConcurrency?: number;
  zoteroDataDirectory?: string;
}

interface ScannedFile {
  absolutePath: string;
  lastModified: number;
  relativePath: string;
  size: number;
}

interface ScannedDirectory {
  absolutePath: string;
  relativePath: string;
}

interface ScannedTree {
  bytes: number;
  directories: ScannedDirectory[];
  files: ScannedFile[];
  fingerprint: string;
  lastModified: number;
}

interface CandidateSnapshot {
  candidate: StorageMaintenanceCandidate;
  fingerprint: string;
  statSize: number;
}

interface AttachmentScan {
  candidateSnapshots: CandidateSnapshot[];
  diagnostics: StorageDiagnostic[];
  documentItemKey: string;
  documentTitle: string;
  inventory: StorageAttachmentInventory;
  libraryID: number;
}

type RecycleEntryKind = StorageMaintenanceCandidateKind | "attachment";

interface RecycleOperationEntry {
  approvedFormulaCount: number;
  attachmentKey: string;
  bytes: number;
  documentItemKey?: string;
  kind: RecycleEntryKind;
  lastModified: number;
  libraryID: number;
  relativePath: string;
  sourceID: string;
  statSize: number;
}

interface PlannedQuarantine {
  entry: RecycleOperationEntry;
  revalidate(): Promise<void>;
}

interface PreparedAttachmentQuarantine {
  entry: RecycleOperationEntry;
  resultCount: number;
  stateToken: string;
}

interface StoredScan {
  candidates: Map<string, CandidateSnapshot>;
  token: string;
}

interface RecycleScan {
  diagnostics: StorageDiagnostic[];
  inventory: RecycleBinInventory;
}

interface PreparedResultGroup {
  attachmentKey: string;
  beforeManifestSha256: string;
  documentItemKey: string;
  entries: RecycleResultEntryV2[];
  libraryID: number;
  manifest: FigureResultManifest;
  manifestSource: string;
}

/**
 * Audits and maintains Formula Forge result storage without widening the
 * normal result store's responsibilities. Destructive work is limited to the
 * versioned recycle area; moving result data shares the store's attachment
 * mutex and always revalidates the scan evidence first.
 */
export class FigureResultMaintenanceService {
  private readonly createOperationID: () => string;
  private readonly getAttachment: (
    libraryID: number,
    attachmentKey: string,
  ) => Promise<FigureResultAttachmentInfo | undefined>;
  private readonly isPathSafe?: (path: string) => boolean | Promise<boolean>;
  private readonly now: () => number;
  private readonly onAttachmentChange?: (
    target: AttachmentMaintenanceTarget,
  ) => void;
  private readonly reveal: (path: string) => void | Promise<void>;
  private readonly scanConcurrency: number;
  private readonly zoteroDataDirectory: string;
  private latestScan?: StoredScan;

  constructor(options: FigureResultMaintenanceServiceOptions = {}) {
    const scanConcurrency =
      options.scanConcurrency ?? FIGURE_RESULT_MAINTENANCE_SCAN_CONCURRENCY;
    if (
      !Number.isInteger(scanConcurrency) ||
      scanConcurrency < 1 ||
      scanConcurrency > FIGURE_RESULT_MAINTENANCE_SCAN_CONCURRENCY
    ) {
      throw new Error("Storage scan concurrency must be between 1 and 4");
    }
    this.scanConcurrency = scanConcurrency;
    this.zoteroDataDirectory =
      options.zoteroDataDirectory ?? Zotero.DataDirectory.dir;
    this.now = options.now ?? Date.now;
    this.onAttachmentChange = options.onAttachmentChange;
    this.createOperationID =
      options.createOperationID ?? (() => createRecordID("cleanup"));
    this.getAttachment = options.getAttachment ?? getZoteroAttachmentInfo;
    this.isPathSafe = options.isPathSafe;
    this.reveal =
      options.reveal ?? ((path: string) => Zotero.File.reveal(path));
  }

  public async inspect(signal?: AbortSignal): Promise<StorageInventory> {
    throwIfAborted(signal);
    const diagnostics: StorageDiagnostic[] = [];
    const attachmentPaths: Array<{
      attachmentKey: string;
      libraryID: number;
      path: string;
    }> = [];
    let ungroupedResultBytes = 0;
    const resultsDirectory = this.resultsDirectory;

    if (await IOUtils.exists(resultsDirectory)) {
      await this.assertSafePath(resultsDirectory);
      for (const libraryPath of await IOUtils.getChildren(resultsDirectory)) {
        throwIfAborted(signal);
        const libraryName = PathUtils.filename(libraryPath);
        const libraryID = parseLibraryID(libraryName);
        const info = await this.safeStat(libraryPath);
        if (libraryID === undefined || info?.type !== "directory") {
          const relativePath = `results/${libraryName}`;
          const tree = await this.tryScanTree(
            libraryPath,
            relativePath,
            diagnostics,
            signal,
          );
          ungroupedResultBytes += tree?.bytes ?? normalizeSize(info?.size);
          diagnostics.push(
            diagnostic(
              "unknown-file",
              relativePath,
              "Unexpected entry in the result root was left untouched",
            ),
          );
          continue;
        }

        for (const attachmentPath of await IOUtils.getChildren(libraryPath)) {
          throwIfAborted(signal);
          const attachmentKey = PathUtils.filename(attachmentPath);
          const attachmentInfo = await this.safeStat(attachmentPath);
          if (
            !isAttachmentKey(attachmentKey) ||
            attachmentInfo?.type !== "directory"
          ) {
            const relativePath = `results/${libraryID}/${attachmentKey}`;
            const tree = await this.tryScanTree(
              attachmentPath,
              relativePath,
              diagnostics,
              signal,
            );
            ungroupedResultBytes +=
              tree?.bytes ?? normalizeSize(attachmentInfo?.size);
            diagnostics.push(
              diagnostic(
                "unknown-file",
                relativePath,
                "Unexpected library entry was left untouched",
                libraryID,
              ),
            );
            continue;
          }
          attachmentPaths.push({
            attachmentKey,
            libraryID,
            path: attachmentPath,
          });
        }
      }
    }

    const scans = await mapWithConcurrency(
      attachmentPaths,
      this.scanConcurrency,
      async ({ attachmentKey, libraryID, path }) => {
        try {
          return await this.scanAttachment(
            libraryID,
            attachmentKey,
            path,
            signal,
          );
        } catch (error) {
          if (signal?.aborted) throw error;
          return {
            candidateSnapshots: [],
            diagnostics: [
              diagnostic(
                isUnsafePathError(error) ? "unsafe-path" : "inaccessible-path",
                `results/${libraryID}/${attachmentKey}`,
                toError(error).message,
                libraryID,
                attachmentKey,
              ),
            ],
            documentItemKey: attachmentKey,
            documentTitle: attachmentKey,
            inventory: {
              ...emptyUsage(),
              attachmentCount: 1,
              approvedFormulaCount: 0,
              attachmentKey,
              attachmentTitle: attachmentKey,
              documentCount: 1,
            },
            libraryID,
          } satisfies AttachmentScan;
        }
      },
      signal,
    );
    throwIfAborted(signal);

    const libraries = aggregateLibraries(scans);
    for (const scan of scans) diagnostics.push(...scan.diagnostics);
    const summary = aggregateUsage(libraries);
    const resultsBytes = summary.bytes + ungroupedResultBytes;
    const recycle = await this.scanRecycleBin(signal);
    diagnostics.push(...recycle.diagnostics);
    const candidates = scans
      .flatMap(({ candidateSnapshots }) => candidateSnapshots)
      .map(({ candidate }) => candidate)
      .sort(compareCandidates);
    const token = createRecordID("scan");
    this.latestScan = {
      candidates: new Map(
        scans
          .flatMap(({ candidateSnapshots }) => candidateSnapshots)
          .map((snapshot) => [snapshot.candidate.id, snapshot]),
      ),
      token,
    };

    return {
      ...summary,
      bytes: resultsBytes,
      candidates,
      caseCount: summary.formulaCaseCount,
      diagnostics: diagnostics.sort(compareDiagnostics),
      libraries,
      libraryCount: libraries.length,
      recycleBin: recycle.inventory,
      recycleBytes: recycle.inventory.bytes,
      resultsBytes,
      scannedAt: new Date(this.now()).toISOString(),
      scanToken: token,
      totalBytes: resultsBytes + recycle.inventory.bytes,
    };
  }

  public async quarantine(
    scanToken: string,
    candidateIDs: readonly string[],
    signal?: AbortSignal,
  ): Promise<CleanupReport> {
    throwIfAborted(signal);
    const scan = this.latestScan;
    if (!scan || scan.token !== scanToken) {
      throw new Error("Storage scan token is stale or unknown");
    }
    const ids = [...new Set(candidateIDs)];
    const failed: MaintenanceFailure[] = [];
    const planned: PlannedQuarantine[] = [];
    for (const id of ids) {
      const snapshot = scan.candidates.get(id);
      if (!snapshot) {
        failed.push({ error: "Candidate was not present in the scan", id });
        continue;
      }
      planned.push({
        entry: {
          approvedFormulaCount: snapshot.candidate.approvedFormulaCount,
          attachmentKey: snapshot.candidate.attachmentKey,
          bytes: snapshot.candidate.bytes,
          kind: snapshot.candidate.kind,
          lastModified: snapshot.candidate.lastModified,
          libraryID: snapshot.candidate.libraryID,
          relativePath: snapshot.candidate.relativePath,
          sourceID: snapshot.candidate.id,
          statSize: snapshot.statSize,
        },
        revalidate: () => this.revalidateCandidate(snapshot),
      });
    }
    const report = await this.executeQuarantine(
      planned,
      ids.length,
      failed,
      signal,
    );
    if (report.quarantined > 0) this.latestScan = undefined;
    return report;
  }

  public async quarantineAttachments(
    targets: readonly FigureResultMaintenanceTarget[],
    signal?: AbortSignal,
  ): Promise<CleanupReport> {
    throwIfAborted(signal);
    const normalizedTargets = deduplicateTargets(targets);
    const attachmentTargets = await this.resolveAttachmentTargets(
      normalizedTargets,
      signal,
    );
    const failed: MaintenanceFailure[] = [...attachmentTargets.failed];
    const planned: PlannedQuarantine[] = [];

    for (const target of attachmentTargets.targets) {
      throwIfAborted(signal);
      const id = `${target.libraryID}/${target.attachmentKey}`;
      let releaseOperation: (() => void) | undefined;
      try {
        releaseOperation = await acquireFigureResultAttachmentOperationLease(
          target.libraryID,
          target.attachmentKey,
          signal,
          this.zoteroDataDirectory,
        );
        const release = await acquireFigureResultAttachmentLock(
          target.libraryID,
          target.attachmentKey,
          signal,
          this.zoteroDataDirectory,
        );
        try {
          const prepared = await this.prepareAttachmentQuarantine(
            target,
            signal,
          );
          assertExpectedAttachmentState(target, prepared);
          planned.push({
            entry: prepared.entry,
            revalidate: async () => {
              const current = await this.prepareAttachmentQuarantine(
                target,
                signal,
              );
              assertExpectedAttachmentState(target, current);
              assertAttachmentStateMatches(prepared, current);
              assertEvidenceMatches(prepared.entry, current.entry);
            },
          });
        } finally {
          release();
        }
      } catch (error) {
        failed.push(maintenanceFailure(error, id));
      } finally {
        releaseOperation?.();
      }
    }

    const report = await this.executeQuarantine(
      planned,
      normalizedTargets.length,
      failed,
      signal,
    );
    if (report.quarantined > 0) this.latestScan = undefined;
    return report;
  }

  public async previewAttachmentQuarantine(
    target: AttachmentMaintenanceTarget,
    signal?: AbortSignal,
  ): Promise<AttachmentRecyclePreview> {
    assertFigureResultAttachmentIdentity(
      target.libraryID,
      target.attachmentKey,
    );
    const releaseOperation = await acquireFigureResultAttachmentOperationLease(
      target.libraryID,
      target.attachmentKey,
      signal,
      this.zoteroDataDirectory,
    );
    try {
      const releaseAttachment = await acquireFigureResultAttachmentLock(
        target.libraryID,
        target.attachmentKey,
        signal,
        this.zoteroDataDirectory,
      );
      try {
        const prepared = await this.prepareAttachmentQuarantine(target, signal);
        return {
          approvedFormulaCount: prepared.entry.approvedFormulaCount,
          bytes: prepared.entry.bytes,
          resultCount: prepared.resultCount,
          stateToken: prepared.stateToken,
        };
      } finally {
        releaseAttachment();
      }
    } finally {
      releaseOperation();
    }
  }

  public async previewQuarantineAttachments(
    targets: readonly FigureResultMaintenanceTarget[],
    signal?: AbortSignal,
  ): Promise<AttachmentRecyclePlan> {
    const normalizedTargets = deduplicateTargets(targets);
    const resolved = await this.resolveAttachmentTargets(
      normalizedTargets,
      signal,
    );
    if (resolved.failed.length || resolved.targets.length === 0) {
      throw new Error("The selected result storage could not be prepared");
    }
    const previews = await Promise.all(
      resolved.targets.map(async (target) => ({
        preview: await this.previewAttachmentQuarantine(target, signal),
        target,
      })),
    );
    return {
      approvedFormulaCount: previews.reduce(
        (sum, { preview }) => sum + preview.approvedFormulaCount,
        0,
      ),
      bytes: previews.reduce((sum, { preview }) => sum + preview.bytes, 0),
      resultCount: previews.reduce(
        (sum, { preview }) => sum + preview.resultCount,
        0,
      ),
      targets: previews.map(({ preview, target }) => ({
        attachmentKey: target.attachmentKey,
        expectedStateToken: preview.stateToken,
        libraryID: target.libraryID,
      })),
    };
  }

  public async prepareResultRecycle(
    targets: readonly ResultRecycleTarget[],
    signal?: AbortSignal,
  ): Promise<ResultRecyclePlan> {
    throwIfAborted(signal);
    const normalized = deduplicateResultTargets(targets);
    if (normalized.length === 0) {
      throw new Error("At least one result must be selected");
    }
    if (normalized.length > FIGURE_RESULT_RECYCLE_RESULT_LIMIT) {
      throw new RangeError(
        `A result recycle operation is limited to ${FIGURE_RESULT_RECYCLE_RESULT_LIMIT} results`,
      );
    }
    const grouped = groupResultTargets(normalized);
    const prepared: PreparedResultGroup[] = [];
    for (const group of grouped) {
      throwIfAborted(signal);
      const releaseLease = await acquireFigureResultAttachmentOperationLease(
        group[0].libraryID,
        group[0].attachmentKey,
        signal,
        this.zoteroDataDirectory,
      );
      try {
        const release = await acquireFigureResultAttachmentLock(
          group[0].libraryID,
          group[0].attachmentKey,
          signal,
          this.zoteroDataDirectory,
        );
        try {
          prepared.push(await this.prepareResultGroup(group, signal));
        } finally {
          release();
        }
      } finally {
        releaseLease();
      }
    }
    const entries = prepared.flatMap(({ entries }) => entries);
    return {
      approvedFormulaCount: entries.filter(({ approvedFormula }) =>
        Boolean(approvedFormula),
      ).length,
      bytes: entries.reduce(
        (sum, entry) =>
          sum + entry.image.size + (entry.formulaCaseFile?.size ?? 0),
        0,
      ),
      expiresAt: new Date(
        this.now() + FIGURE_RESULT_RECYCLE_RETENTION_MS,
      ).toISOString(),
      resultCount: entries.length,
      targets: entries.map((entry) => ({
        attachmentKey: entry.attachmentKey,
        libraryID: entry.libraryID,
        resultID: entry.resultID,
        stateToken: entry.stateToken,
      })),
    };
  }

  public async commitResultRecycle(
    plan: ResultRecyclePlan,
    signal?: AbortSignal,
  ): Promise<ResultRecycleCommitReport> {
    throwIfAborted(signal);
    if (
      plan.resultCount !== plan.targets.length ||
      plan.targets.length === 0 ||
      plan.targets.length > FIGURE_RESULT_RECYCLE_RESULT_LIMIT
    ) {
      throw new Error("Result recycle plan is invalid or exceeds the limit");
    }
    const operationID = await this.reserveOperationID();
    const releaseOperation = await acquireFigureResultRecycleOperationLock(
      operationID,
      signal,
      this.zoteroDataDirectory,
    );
    const failed: ResultRecycleCommitFailure[] = [];
    const warnings: MaintenanceFailure[] = [];
    const movedResultIDs: string[] = [];
    try {
      const createdAt = new Date(this.now()).toISOString();
      const preparedGroups: PreparedResultGroup[] = [];
      for (const targets of groupResultTargets(plan.targets)) {
        const identity = targets[0];
        let releaseLease: (() => void) | undefined;
        try {
          throwIfAborted(signal);
          releaseLease = await acquireFigureResultAttachmentOperationLease(
            identity.libraryID,
            identity.attachmentKey,
            signal,
            this.zoteroDataDirectory,
          );
          const release = await acquireFigureResultAttachmentLock(
            identity.libraryID,
            identity.attachmentKey,
            signal,
            this.zoteroDataDirectory,
          );
          try {
            const prepared = await this.prepareResultGroup(targets, signal);
            for (const entry of prepared.entries) {
              const expected = targets.find(
                ({ resultID }) => resultID === entry.resultID,
              );
              if (!expected || expected.stateToken !== entry.stateToken) {
                throw new AttachmentStateChangedError();
              }
            }
            preparedGroups.push(prepared);
          } finally {
            release();
          }
        } catch (error) {
          failed.push(
            resultCommitFailure(
              error,
              identity,
              targets.map(({ resultID }) => resultID),
            ),
          );
        } finally {
          releaseLease?.();
        }
      }

      const candidateGroups = await Promise.all(
        preparedGroups.map(async (prepared) => {
          const after = createManifestWithoutResults(
            prepared.manifest,
            prepared.manifestSource,
            new Set(prepared.entries.map(({ resultID }) => resultID)),
            createdAt,
          );
          return {
            attachmentKey: prepared.attachmentKey,
            documentItemKey: prepared.documentItemKey,
            entries: prepared.entries,
            libraryID: prepared.libraryID,
            state: "prepared" as const,
            transition: {
              afterManifestSha256: await sha256Text(
                serializeFigureResultManifest(after),
              ),
              beforeManifestSha256: prepared.beforeManifestSha256,
              kind: "quarantine" as const,
            },
          };
        }),
      );
      let operation: RecycleOperationManifestV2 = {
        createdAt,
        expiresAt: new Date(
          Date.parse(createdAt) + FIGURE_RESULT_RECYCLE_RETENTION_MS,
        ).toISOString(),
        groups: [],
        operationID,
        operationKind: "result-batch",
        schemaVersion: FIGURE_RESULT_RECYCLE_BATCH_SCHEMA_VERSION,
      };

      for (const prepared of preparedGroups) {
        const identity = {
          attachmentKey: prepared.attachmentKey,
          libraryID: prepared.libraryID,
        };
        const resultIDs = prepared.entries.map(({ resultID }) => resultID);
        let releaseLease: (() => void) | undefined;
        try {
          throwIfAborted(signal);
          releaseLease = await acquireFigureResultAttachmentOperationLease(
            identity.libraryID,
            identity.attachmentKey,
            signal,
            this.zoteroDataDirectory,
          );
          const release = await acquireFigureResultAttachmentLock(
            identity.libraryID,
            identity.attachmentKey,
            signal,
            this.zoteroDataDirectory,
          );
          try {
            const current = await this.prepareResultGroup(
              prepared.entries.map(({ resultID, stateToken }) => ({
                ...identity,
                resultID,
                stateToken,
              })),
              signal,
            );
            assertPreparedResultGroupMatches(prepared, current);
            for (const entry of prepared.entries) {
              await this.copyResultPayload(operationID, entry);
            }
            const journalGroup = candidateGroups.find((group) =>
              sameAttachment(group, identity),
            );
            if (!journalGroup)
              throw new Error("Recycle group journal is missing");
            operation = {
              ...operation,
              groups: [...operation.groups, journalGroup],
            };
            await this.writeRecycleOperation(operation);
            const after = createManifestWithoutResults(
              current.manifest,
              current.manifestSource,
              new Set(resultIDs),
              createdAt,
            );
            await this.writeLiveManifest(identity, after);
            operation = {
              ...operation,
              groups: operation.groups.map((group) =>
                sameAttachment(group, identity)
                  ? { ...group, state: "quarantined" }
                  : group,
              ),
            };
            await this.writeRecycleOperation(operation);
            movedResultIDs.push(...resultIDs);
            for (const entry of prepared.entries) {
              await this.removeLiveResultArtifacts(entry, warnings);
            }
            this.notifyResultGroupChange(identity);
          } finally {
            release();
          }
        } catch (error) {
          failed.push(resultCommitFailure(error, identity, resultIDs));
          const journalGroup = operation.groups.find((group) =>
            sameAttachment(group, identity),
          );
          try {
            const liveHash = journalGroup
              ? await this.getGroupLiveManifestHash(journalGroup)
              : undefined;
            if (
              !journalGroup ||
              liveHash === journalGroup.transition?.beforeManifestSha256
            ) {
              await this.removeV2GroupPayload(operationID, {
                ...(journalGroup ??
                  candidateGroups.find((group) =>
                    sameAttachment(group, identity),
                  )!),
              });
              if (journalGroup) {
                operation = removeV2Group(operation, journalGroup);
                if (operation.groups.length > 0) {
                  await this.writeRecycleOperation(operation);
                }
              }
            }
          } catch (cleanupError) {
            warnings.push({
              error: toError(cleanupError).message,
              id: `${identity.libraryID}/${identity.attachmentKey}`,
            });
          }
        } finally {
          releaseLease?.();
        }
      }

      if (operation.groups.length === 0) {
        await this.removeRecycleOperation(operation);
      }
      if (movedResultIDs.length > 0) this.latestScan = undefined;
      return {
        failed,
        movedResultIDs,
        ...(movedResultIDs.length > 0 ? { operationID } : {}),
        warnings,
      };
    } finally {
      releaseOperation();
    }
  }

  public async restoreRecycleOperation(
    operationID: string,
  ): Promise<RestoreReport> {
    return this.restore(operationID);
  }

  public async purgeRecycleOperation(
    operationID: string,
  ): Promise<CleanupReport> {
    return this.emptyRecycleBin([operationID]);
  }

  public async recoverRecycleOperations(): Promise<void> {
    for (const operationID of await this.listRecycleOperationIDs()) {
      let release: (() => void) | undefined;
      try {
        release = await acquireFigureResultRecycleOperationLock(
          operationID,
          undefined,
          this.zoteroDataDirectory,
        );
        const operation = await this.readRecycleOperation(operationID);
        if (operation.schemaVersion !== 2) continue;
        await this.recoverResultRecycleOperation(operation);
      } catch (error) {
        Zotero.logError(toError(error));
      } finally {
        release?.();
      }
    }
  }

  public async restore(operationID: string): Promise<RestoreReport> {
    assertFigureResultRecycleOperationID(operationID);
    const releaseOperation = await acquireFigureResultRecycleOperationLock(
      operationID,
      undefined,
      this.zoteroDataDirectory,
    );
    try {
      const operation = await this.readRecycleOperation(operationID);
      if (operation.schemaVersion === 2) {
        const recovered = await this.recoverResultRecycleOperation(operation);
        if (!recovered) {
          return {
            bytes: 0,
            complete: true,
            conflicts: [],
            failed: [],
            operationID,
            restored: 0,
          };
        }
        return await this.restoreResultRecycleOperation(recovered);
      }
      const conflicts: RestoreReport["conflicts"] = [];
      const failed: MaintenanceFailure[] = [];
      let restored = 0;
      let bytes = 0;
      for (const entry of operation.entries) {
        const payloadPath = this.payloadPath(operationID, entry.relativePath);
        if (!(await IOUtils.exists(payloadPath))) continue;
        const releaseOperationLease =
          entry.kind === "attachment"
            ? await acquireFigureResultAttachmentOperationLease(
                entry.libraryID,
                entry.attachmentKey,
                undefined,
                this.zoteroDataDirectory,
              )
            : undefined;
        try {
          const releaseAttachment = await acquireFigureResultAttachmentLock(
            entry.libraryID,
            entry.attachmentKey,
            undefined,
            this.zoteroDataDirectory,
          );
          try {
            const destination = this.absoluteResultPath(entry.relativePath);
            try {
              await this.assertSafePath(payloadPath);
              await this.assertPayloadEvidence(payloadPath, entry);
              await this.assertSafePathParent(destination);
            } catch (error) {
              conflicts.push({
                reason: "unsafe-path",
                relativePath: entry.relativePath,
              });
              continue;
            }
            if (await IOUtils.exists(destination)) {
              conflicts.push({
                reason: "destination-exists",
                relativePath: entry.relativePath,
              });
              continue;
            }
            try {
              const parent = pathParent(destination);
              if (!parent) {
                throw new Error("Restore destination has no parent");
              }
              await IOUtils.makeDirectory(parent, {
                createAncestors: true,
                ignoreExisting: true,
              });
              await this.assertSafePathParent(destination);
              await IOUtils.move(payloadPath, destination, {
                noOverwrite: true,
              });
              restored++;
              bytes += entry.bytes;
              this.notifyAttachmentChanges([entry]);
            } catch (error) {
              failed.push({
                error: toError(error).message,
                id: entry.relativePath,
              });
            }
          } finally {
            releaseAttachment();
          }
        } finally {
          releaseOperationLease?.();
        }
      }

      const remainingEntries = await this.listRecoverableEntries(operation);
      const remaining = remainingEntries.length;
      let complete =
        remaining === 0 && conflicts.length === 0 && failed.length === 0;
      if (remaining === 0) {
        try {
          await this.removeRecycleOperation(operation);
        } catch (error) {
          failed.push({ error: toError(error).message, id: operationID });
          complete = false;
        }
      } else if (remainingEntries.length !== operation.entries.length) {
        try {
          await this.writeRecycleOperation({
            ...operation,
            entries: remainingEntries,
          });
        } catch (error) {
          failed.push({ error: toError(error).message, id: operationID });
          complete = false;
        }
      }
      if (restored > 0) this.latestScan = undefined;
      return {
        bytes,
        complete,
        conflicts,
        failed,
        operationID,
        restored,
      };
    } finally {
      releaseOperation();
    }
  }

  public async purgeExpired(now = this.now()): Promise<CleanupReport> {
    if (!Number.isFinite(now)) throw new Error("Purge time is invalid");
    const operations = await this.listRecycleOperationIDs();
    const expired: string[] = [];
    const failed: MaintenanceFailure[] = [];
    for (const operationID of operations) {
      try {
        const operation = await this.readRecycleOperation(operationID);
        if (Date.parse(operation.expiresAt) > now) continue;
        if (operation.schemaVersion === 1) {
          expired.push(operationID);
          continue;
        }
        if (!operation.groups.every(({ state }) => state === "quarantined")) {
          continue;
        }
        await this.assertResultRecycleOperationPayload(operation);
        expired.push(operationID);
      } catch (error) {
        failed.push({ error: toError(error).message, id: operationID });
      }
    }
    const report = await this.purgeOperations(expired);
    return {
      ...report,
      failed: [...failed, ...report.failed],
      requested: expired.length,
    };
  }

  public async emptyRecycleBin(
    operationIDs: readonly string[],
  ): Promise<CleanupReport> {
    const ids = [...new Set(operationIDs)];
    for (const id of ids) assertFigureResultRecycleOperationID(id);
    return this.purgeOperations(ids);
  }

  public async revealStorage(): Promise<void> {
    await IOUtils.makeDirectory(this.dataDirectory, {
      createAncestors: true,
      ignoreExisting: true,
    });
    await this.assertSafePath(this.dataDirectory);
    await this.reveal(this.dataDirectory);
  }

  private get dataDirectory(): string {
    return getFigureResultDataDirectory(this.zoteroDataDirectory);
  }

  private get resultsDirectory(): string {
    return getFigureResultResultsDirectory(this.zoteroDataDirectory);
  }

  private get recycleDirectory(): string {
    return getFigureResultRecycleDirectory(this.zoteroDataDirectory);
  }

  private async scanAttachment(
    libraryID: number,
    attachmentKey: string,
    path: string,
    signal?: AbortSignal,
  ): Promise<AttachmentScan> {
    const relativeRoot = `results/${libraryID}/${attachmentKey}`;
    const tree = await this.scanTree(path, relativeRoot, signal);
    const diagnostics: StorageDiagnostic[] = [];
    const candidateSnapshots: CandidateSnapshot[] = [];
    const files = new Map(
      tree.files.map((file) => [
        relativeFromAttachment(file.relativePath, libraryID, attachmentKey),
        file,
      ]),
    );
    const attachmentInfo = await this.getAttachment(libraryID, attachmentKey);
    if (attachmentInfo) {
      assertAttachmentInfoMatches({ attachmentKey, libraryID }, attachmentInfo);
    }
    const effectiveInfo =
      attachmentInfo ?? fallbackAttachmentInfo(libraryID, attachmentKey);
    let orphanedAttachment: CandidateSnapshot | undefined;

    let manifest: FigureResultManifest | undefined;
    const manifestFile = files.get("manifest.json");
    if (!manifestFile) {
      diagnostics.push(
        diagnostic(
          "corrupt-manifest",
          `${relativeRoot}/manifest.json`,
          "Attachment result directory has no manifest",
          libraryID,
          attachmentKey,
        ),
      );
    } else {
      try {
        manifest = decodeFigureResultManifest(
          await IOUtils.readUTF8(manifestFile.absolutePath),
          { attachmentKey, libraryID },
        );
      } catch (error) {
        diagnostics.push(
          diagnostic(
            isUnsupportedSchemaError(error)
              ? "unsupported-manifest"
              : "corrupt-manifest",
            manifestFile.relativePath,
            toError(error).message,
            libraryID,
            attachmentKey,
          ),
        );
      }
    }

    // A directory with an unreadable/unknown manifest is never offered as a
    // cleanup candidate, even if Zotero no longer has the attachment. It stays
    // diagnostic-only because its ownership cannot be proven safely.
    if (!attachmentInfo && manifest) {
      const rootInfo = await IOUtils.stat(path);
      orphanedAttachment = this.createCandidateSnapshot(
        "orphaned-attachment",
        relativeRoot,
        libraryID,
        attachmentKey,
        tree.bytes,
        tree.lastModified,
        normalizeSize(rootInfo.size),
        tree.fingerprint,
      );
    }

    const referencedImages = new Set(
      manifest?.results.map(({ imageFile }) => imageFile) ?? [],
    );
    const formulaResultIDs = new Set(
      manifest?.results
        .filter(({ kind }) => kind === "formula")
        .map(({ id }) => id) ?? [],
    );
    let approvedFormulaCount = 0;
    let recoverableApprovedFormulaCount = 0;
    let formulaCaseCount = 0;

    for (const imageFile of referencedImages) {
      if (!files.has(imageFile)) {
        diagnostics.push(
          diagnostic(
            "missing-image",
            `${relativeRoot}/${imageFile}`,
            "Manifest references an image that does not exist",
            libraryID,
            attachmentKey,
          ),
        );
      }
    }

    for (const file of tree.files) {
      const localPath = relativeFromAttachment(
        file.relativePath,
        libraryID,
        attachmentKey,
      );
      if (localPath === "manifest.json") continue;
      if (TEMPORARY_FILE_PATTERN.test(localPath)) {
        if (
          this.now() - file.lastModified >=
          FIGURE_RESULT_STALE_TEMPORARY_AGE_MS
        ) {
          candidateSnapshots.push(
            this.createCandidateSnapshot(
              "stale-temporary",
              file.relativePath,
              libraryID,
              attachmentKey,
              file.size,
              file.lastModified,
              file.size,
              fileFingerprint(file),
            ),
          );
        }
        continue;
      }
      const imageMatch = /^images\/([a-z0-9][a-z0-9-]{0,127})\.png$/.exec(
        localPath,
      );
      if (imageMatch) {
        if (manifest && !referencedImages.has(localPath)) {
          candidateSnapshots.push(
            this.createCandidateSnapshot(
              "unreferenced-image",
              file.relativePath,
              libraryID,
              attachmentKey,
              file.size,
              file.lastModified,
              file.size,
              fileFingerprint(file),
            ),
          );
        }
        continue;
      }
      const caseMatch =
        /^formula-cases\/([a-z0-9][a-z0-9-]{0,127})\.json$/.exec(localPath);
      if (caseMatch) {
        formulaCaseCount++;
        try {
          const formulaCase = decodeFormulaCase(
            await IOUtils.readUTF8(file.absolutePath),
            caseMatch[1],
          );
          const humanApproved = isFormulaCaseHumanApproved(formulaCase);
          if (humanApproved) recoverableApprovedFormulaCount++;
          if (humanApproved && formulaResultIDs.has(caseMatch[1])) {
            approvedFormulaCount++;
          }
          if (manifest && !formulaResultIDs.has(caseMatch[1])) {
            candidateSnapshots.push(
              this.createCandidateSnapshot(
                "unreferenced-formula-case",
                file.relativePath,
                libraryID,
                attachmentKey,
                file.size,
                file.lastModified,
                file.size,
                fileFingerprint(file),
                humanApproved ? 1 : 0,
              ),
            );
          }
        } catch (error) {
          diagnostics.push(
            diagnostic(
              isUnsupportedSchemaError(error)
                ? "unsupported-manifest"
                : "unknown-file",
              file.relativePath,
              `Formula case was left untouched: ${toError(error).message}`,
              libraryID,
              attachmentKey,
            ),
          );
        }
        continue;
      }
      diagnostics.push(
        diagnostic(
          "unknown-file",
          file.relativePath,
          "Unknown result file was left untouched",
          libraryID,
          attachmentKey,
        ),
      );
    }

    for (const directory of tree.directories) {
      const localPath = relativeFromAttachment(
        directory.relativePath,
        libraryID,
        attachmentKey,
      );
      if (localPath === "images" || localPath === "formula-cases") continue;
      diagnostics.push(
        diagnostic(
          "unknown-file",
          directory.relativePath,
          "Unknown result directory was left untouched",
          libraryID,
          attachmentKey,
        ),
      );
    }

    if (orphanedAttachment) {
      orphanedAttachment.candidate.approvedFormulaCount =
        recoverableApprovedFormulaCount;
    }

    const pngFiles = tree.files.filter(({ relativePath }) =>
      /\.png$/i.test(relativePath),
    );
    return {
      candidateSnapshots: attachmentInfo
        ? candidateSnapshots
        : orphanedAttachment
          ? [orphanedAttachment]
          : [],
      diagnostics,
      documentItemKey: effectiveInfo.documentItemKey,
      documentTitle: effectiveInfo.documentTitle,
      inventory: {
        attachmentCount: 1,
        attachmentKey,
        attachmentTitle: effectiveInfo.attachmentTitle,
        approvedFormulaCount,
        bytes: tree.bytes,
        documentCount: 1,
        formulaCaseCount,
        pngBytes: pngFiles.reduce((sum, file) => sum + file.size, 0),
        pngCount: pngFiles.length,
        resultCount: manifest?.results.length ?? 0,
      },
      libraryID,
    };
  }

  private createCandidateSnapshot(
    kind: StorageMaintenanceCandidateKind,
    relativePath: string,
    libraryID: number,
    attachmentKey: string,
    bytes: number,
    lastModified: number,
    statSize: number,
    fingerprint: string,
    approvedFormulaCount = 0,
  ): CandidateSnapshot {
    return {
      candidate: {
        approvedFormulaCount,
        attachmentKey,
        bytes,
        id: `candidate-${hashString(`${kind}|${relativePath}`)}`,
        kind,
        lastModified,
        libraryID,
        relativePath,
      },
      fingerprint,
      statSize,
    };
  }

  private async revalidateCandidate(
    snapshot: CandidateSnapshot,
  ): Promise<void> {
    const { candidate } = snapshot;
    const absolutePath = this.absoluteResultPath(candidate.relativePath);
    await this.assertSafePath(absolutePath);
    if (!(await IOUtils.exists(absolutePath))) {
      throw new Error("Maintenance candidate no longer exists");
    }

    if (candidate.kind === "orphaned-attachment") {
      const attachment = await this.getAttachment(
        candidate.libraryID,
        candidate.attachmentKey,
      );
      if (attachment) throw new Error("Attachment now exists in Zotero");
      const tree = await this.scanTree(absolutePath, candidate.relativePath);
      const stat = await IOUtils.stat(absolutePath);
      if (
        tree.bytes !== candidate.bytes ||
        tree.lastModified !== candidate.lastModified ||
        tree.fingerprint !== snapshot.fingerprint ||
        normalizeSize(stat.size) !== snapshot.statSize
      ) {
        throw new Error("Attachment directory changed after the storage scan");
      }
      return;
    }

    const stat = await IOUtils.stat(absolutePath);
    const size = normalizeSize(stat.size);
    const lastModified = normalizeTime(stat.lastModified);
    if (
      size !== snapshot.statSize ||
      size !== candidate.bytes ||
      lastModified !== candidate.lastModified ||
      fileFingerprint({
        lastModified,
        relativePath: candidate.relativePath,
        size,
      }) !== snapshot.fingerprint
    ) {
      throw new Error("Maintenance candidate changed after the storage scan");
    }

    if (candidate.kind === "stale-temporary") {
      if (
        !TEMPORARY_FILE_PATTERN.test(candidate.relativePath) ||
        this.now() - lastModified < FIGURE_RESULT_STALE_TEMPORARY_AGE_MS
      ) {
        throw new Error("Temporary file is no longer eligible for cleanup");
      }
      return;
    }

    const manifest = await this.readCurrentManifest(
      candidate.libraryID,
      candidate.attachmentKey,
    );
    const localPath = relativeFromAttachment(
      candidate.relativePath,
      candidate.libraryID,
      candidate.attachmentKey,
    );
    if (candidate.kind === "unreferenced-image") {
      if (manifest.results.some(({ imageFile }) => imageFile === localPath)) {
        throw new Error("Image became referenced after the storage scan");
      }
      return;
    }

    const match = /^formula-cases\/([^/]+)\.json$/.exec(localPath);
    if (!match || !RESULT_ID_PATTERN.test(match[1])) {
      throw new Error("Formula case path is invalid");
    }
    decodeFormulaCase(await IOUtils.readUTF8(absolutePath), match[1]);
    if (
      manifest.results.some(
        ({ id, kind }) => id === match[1] && kind === "formula",
      )
    ) {
      throw new Error("Formula case became referenced after the storage scan");
    }
  }

  private async executeQuarantine(
    candidates: readonly PlannedQuarantine[],
    requested: number,
    initialFailures: readonly MaintenanceFailure[],
    signal?: AbortSignal,
  ): Promise<CleanupReport> {
    throwIfAborted(signal);
    const planned = removeOverlappingPlans(candidates);
    const failed = [...initialFailures];
    if (planned.length === 0) return emptyCleanupReport(requested, failed);

    const operationID = await this.reserveOperationID();
    let releaseOperation: (() => void) | undefined;
    try {
      releaseOperation = await acquireFigureResultRecycleOperationLock(
        operationID,
        signal,
        this.zoteroDataDirectory,
      );
    } catch (error) {
      await IOUtils.remove(this.operationDirectory(operationID), {
        ignoreAbsent: true,
        recursive: true,
      });
      throw error;
    }
    try {
      const now = this.now();
      const operation: RecycleOperationManifest = {
        createdAt: new Date(now).toISOString(),
        entries: planned.map(({ entry }) => entry),
        expiresAt: new Date(
          now + FIGURE_RESULT_RECYCLE_RETENTION_MS,
        ).toISOString(),
        operationID,
        schemaVersion: FIGURE_RESULT_RECYCLE_SCHEMA_VERSION,
      };
      await this.writeRecycleOperation(operation);

      const moved: RecycleOperationEntry[] = [];
      for (const candidate of planned) {
        throwIfAborted(signal);
        const { entry } = candidate;
        const releaseOperationLease =
          entry.kind === "attachment"
            ? await acquireFigureResultAttachmentOperationLease(
                entry.libraryID,
                entry.attachmentKey,
                signal,
                this.zoteroDataDirectory,
              )
            : undefined;
        try {
          let movedEntry: RecycleOperationEntry | undefined;
          const release = await acquireFigureResultAttachmentLock(
            entry.libraryID,
            entry.attachmentKey,
            signal,
            this.zoteroDataDirectory,
          );
          try {
            await candidate.revalidate();
            const source = this.absoluteResultPath(entry.relativePath);
            const destination = this.payloadPath(
              operationID,
              entry.relativePath,
            );
            await this.assertSafePath(source);
            await this.assertSafePathParent(destination);
            if (await IOUtils.exists(destination)) {
              throw new Error("Recycle destination already exists");
            }
            const parent = pathParent(destination);
            if (!parent) throw new Error("Recycle destination has no parent");
            await IOUtils.makeDirectory(parent, {
              createAncestors: true,
              ignoreExisting: true,
            });
            await this.assertSafePathParent(destination);
            await IOUtils.move(source, destination, { noOverwrite: true });
            moved.push(entry);
            movedEntry = entry;
          } finally {
            release();
          }
          if (movedEntry) this.notifyAttachmentChanges([movedEntry]);
        } catch (error) {
          failed.push(maintenanceFailure(error, entry.sourceID));
        } finally {
          releaseOperationLease?.();
        }
      }

      if (moved.length === 0) {
        await this.removeRecycleOperation(operation);
        return emptyCleanupReport(requested, failed);
      }
      try {
        await this.writeRecycleOperation({ ...operation, entries: moved });
      } catch (error) {
        failed.push({ error: toError(error).message, id: operationID });
      }
      return {
        approvedFormulaCount: moved.reduce(
          (sum, entry) => sum + entry.approvedFormulaCount,
          0,
        ),
        bytes: moved.reduce((sum, entry) => sum + entry.bytes, 0),
        failed,
        operationID,
        purged: 0,
        quarantined: moved.length,
        requested,
        skipped: Math.max(0, requested - moved.length - failed.length),
      };
    } catch (error) {
      const manifestPath = PathUtils.join(
        this.operationDirectory(operationID),
        "operation.json",
      );
      if (!(await IOUtils.exists(manifestPath))) {
        await IOUtils.remove(this.operationDirectory(operationID), {
          ignoreAbsent: true,
          recursive: true,
        });
      }
      throw error;
    } finally {
      releaseOperation();
    }
  }

  private notifyAttachmentChanges(
    entries: readonly RecycleOperationEntry[],
  ): void {
    if (!this.onAttachmentChange) return;
    const notified = new Set<string>();
    for (const entry of entries) {
      if (entry.kind !== "attachment") continue;
      const identity = `${entry.libraryID}:${entry.attachmentKey}`;
      if (notified.has(identity)) continue;
      notified.add(identity);
      try {
        this.onAttachmentChange({
          attachmentKey: entry.attachmentKey,
          libraryID: entry.libraryID,
        });
      } catch (error) {
        Zotero.logError(toError(error));
      }
    }
  }

  private async prepareAttachmentQuarantine(
    target: AttachmentMaintenanceTarget,
    signal?: AbortSignal,
  ): Promise<PreparedAttachmentQuarantine> {
    assertFigureResultAttachmentIdentity(
      target.libraryID,
      target.attachmentKey,
    );
    const info = await this.getAttachment(
      target.libraryID,
      target.attachmentKey,
    );
    if (!info) {
      throw new Error("Attachment does not exist in Zotero");
    }
    assertAttachmentInfoMatches(target, info);
    const path = getFigureResultAttachmentDirectory(
      target.libraryID,
      target.attachmentKey,
      this.zoteroDataDirectory,
    );
    if (!(await IOUtils.exists(path))) {
      throw new Error("Attachment has no local result directory");
    }
    const tree = await this.scanTree(
      path,
      `results/${target.libraryID}/${target.attachmentKey}`,
      signal,
    );
    const recycleState = await this.readAttachmentRecycleState(
      target.libraryID,
      target.attachmentKey,
      info.documentItemKey,
      tree.fingerprint,
    );
    const stat = await IOUtils.stat(path);
    return {
      entry: {
        approvedFormulaCount: recycleState.approvedFormulaCount,
        attachmentKey: target.attachmentKey,
        bytes: tree.bytes,
        documentItemKey: info.documentItemKey,
        kind: "attachment",
        lastModified: tree.lastModified,
        libraryID: target.libraryID,
        relativePath: `results/${target.libraryID}/${target.attachmentKey}`,
        sourceID: `${target.libraryID}/${target.attachmentKey}`,
        statSize: normalizeSize(stat.size),
      },
      resultCount: recycleState.manifest.results.length,
      stateToken: recycleState.stateToken,
    };
  }

  private async prepareResultGroup(
    targets: readonly ResultRecycleTarget[],
    signal?: AbortSignal,
  ): Promise<PreparedResultGroup> {
    const first = targets[0];
    if (!first) throw new Error("Result recycle attachment group is empty");
    assertFigureResultAttachmentIdentity(first.libraryID, first.attachmentKey);
    if (
      targets.some(
        (target) =>
          target.libraryID !== first.libraryID ||
          target.attachmentKey !== first.attachmentKey,
      )
    ) {
      throw new Error("Result recycle attachment group has mixed owners");
    }
    const info = await this.getAttachment(first.libraryID, first.attachmentKey);
    if (!info) throw new Error("Attachment does not exist in Zotero");
    assertAttachmentInfoMatches(first, info);
    const directory = getFigureResultAttachmentDirectory(
      first.libraryID,
      first.attachmentKey,
      this.zoteroDataDirectory,
    );
    const manifestPath = PathUtils.join(directory, "manifest.json");
    await this.assertSafePath(manifestPath);
    const manifestSource = await IOUtils.readUTF8(manifestPath);
    const manifest = decodeFigureResultManifest(manifestSource, {
      attachmentKey: first.attachmentKey,
      libraryID: first.libraryID,
    });
    const rawMetadata = parseRawManifestMetadata(manifestSource);
    const byID = new Map(manifest.results.map((result) => [result.id, result]));
    const entries: RecycleResultEntryV2[] = [];
    for (const target of targets) {
      throwIfAborted(signal);
      if (!RESULT_ID_PATTERN.test(target.resultID)) {
        throw new Error(`Figure result ID is invalid: ${target.resultID}`);
      }
      const record = byID.get(target.resultID);
      if (!record) {
        throw new AttachmentStateChangedError();
      }
      const imagePath = PathUtils.join(
        directory,
        ...record.imageFile.split("/"),
      );
      await this.assertSafePath(imagePath);
      const imageBytes = await IOUtils.read(imagePath);
      const imageSha256 = await sha256Bytes(imageBytes);
      const imageRelativePath = `results/${first.libraryID}/${first.attachmentKey}/${record.imageFile}`;
      let formulaCase: RecycleResultEntryV2["formulaCase"];
      let formulaCaseFile: RecycleResultEntryV2["formulaCaseFile"];
      let approvedFormula = false;
      if (record.kind === "formula") {
        const caseRelativePath = `results/${first.libraryID}/${first.attachmentKey}/formula-cases/${record.id}.json`;
        const casePath = this.absoluteResultPath(caseRelativePath);
        if (await IOUtils.exists(casePath)) {
          await this.assertSafePath(casePath);
          const caseSource = await IOUtils.readUTF8(casePath);
          formulaCase = decodeFormulaCase(caseSource, record.id);
          approvedFormula = isFormulaCaseHumanApproved(formulaCase);
          formulaCaseFile = {
            payloadRelativePath: `groups/${first.libraryID}/${first.attachmentKey}/${record.id}/formula-case.json`,
            relativePath: caseRelativePath,
            sha256: await sha256Text(caseSource),
            size: utf8Size(caseSource),
          };
        }
      }
      const imageCache = readRawResultImageCache(rawMetadata, record.id);
      const translations = readRawResultTranslations(rawMetadata, record.id);
      const stateToken = await computeResultRecycleStateToken({
        attachmentKey: first.attachmentKey,
        documentItemKey: info.documentItemKey,
        formulaCase,
        formulaCaseFile,
        image: { sha256: imageSha256 },
        imageCache,
        libraryID: first.libraryID,
        record,
        translations,
      });
      entries.push({
        approvedFormula,
        attachmentKey: first.attachmentKey,
        documentItemKey: info.documentItemKey,
        ...(formulaCase ? { formulaCase } : {}),
        ...(formulaCaseFile ? { formulaCaseFile } : {}),
        image: {
          payloadRelativePath: `groups/${first.libraryID}/${first.attachmentKey}/${record.id}/image.png`,
          relativePath: imageRelativePath,
          sha256: imageSha256,
          size: imageBytes.byteLength,
        },
        ...(imageCache ? { imageCache } : {}),
        libraryID: first.libraryID,
        record,
        resultID: record.id,
        stateToken,
        ...(translations ? { translations } : {}),
      });
    }
    return {
      attachmentKey: first.attachmentKey,
      beforeManifestSha256: await sha256Text(manifestSource),
      documentItemKey: info.documentItemKey,
      entries,
      libraryID: first.libraryID,
      manifest,
      manifestSource,
    };
  }

  private async copyResultPayload(
    operationID: string,
    entry: RecycleResultEntryV2,
  ): Promise<void> {
    await this.copyPayloadFile(
      this.absoluteResultPath(entry.image.relativePath),
      this.v2PayloadPath(operationID, entry.image.payloadRelativePath),
      entry.image.sha256,
      entry.image.size,
      false,
    );
    if (entry.formulaCaseFile) {
      await this.copyPayloadFile(
        this.absoluteResultPath(entry.formulaCaseFile.relativePath),
        this.v2PayloadPath(
          operationID,
          entry.formulaCaseFile.payloadRelativePath,
        ),
        entry.formulaCaseFile.sha256,
        entry.formulaCaseFile.size,
        true,
      );
    }
  }

  private async copyPayloadFile(
    source: string,
    destination: string,
    expectedSha256: string,
    expectedSize: number,
    text: boolean,
  ): Promise<void> {
    await this.assertSafePath(source);
    await this.assertSafePathParent(destination);
    const parent = pathParent(destination);
    if (!parent) throw new Error("Recycle payload has no parent directory");
    await IOUtils.makeDirectory(parent, {
      createAncestors: true,
      ignoreExisting: true,
    });
    const temporaryPath = `${destination}.part-${createRecordID("copy")}`;
    try {
      if (text) {
        const sourceText = await IOUtils.readUTF8(source);
        await IOUtils.writeUTF8(temporaryPath, sourceText);
      } else {
        await IOUtils.write(temporaryPath, await IOUtils.read(source));
      }
      await this.assertFileHash(
        temporaryPath,
        expectedSha256,
        expectedSize,
        text,
      );
      await IOUtils.move(temporaryPath, destination, { noOverwrite: true });
      await this.assertFileHash(
        destination,
        expectedSha256,
        expectedSize,
        text,
      );
    } finally {
      await IOUtils.remove(temporaryPath, { ignoreAbsent: true });
    }
  }

  private async assertFileHash(
    path: string,
    expectedSha256: string,
    expectedSize: number,
    text: boolean,
  ): Promise<void> {
    const stat = await IOUtils.stat(path);
    const hash = text
      ? await sha256Text(await IOUtils.readUTF8(path))
      : await sha256Bytes(await IOUtils.read(path));
    if (normalizeSize(stat.size) !== expectedSize || hash !== expectedSha256) {
      throw new Error("Recycle payload hash verification failed");
    }
  }

  private async writeLiveManifest(
    identity: AttachmentMaintenanceTarget,
    manifest: FigureResultManifest,
  ): Promise<void> {
    const path = PathUtils.join(
      getFigureResultAttachmentDirectory(
        identity.libraryID,
        identity.attachmentKey,
        this.zoteroDataDirectory,
      ),
      "manifest.json",
    );
    const temporaryPath = `${path}.part-${createRecordID("recycle")}`;
    try {
      await IOUtils.writeUTF8(
        temporaryPath,
        serializeFigureResultManifest(manifest),
      );
      await IOUtils.move(temporaryPath, path, { noOverwrite: false });
    } finally {
      await IOUtils.remove(temporaryPath, { ignoreAbsent: true });
    }
  }

  private async removeLiveResultArtifacts(
    entry: RecycleResultEntryV2,
    warnings: MaintenanceFailure[],
  ): Promise<void> {
    for (const file of [entry.image, entry.formulaCaseFile].filter(
      (candidate): candidate is NonNullable<typeof candidate> =>
        candidate !== undefined,
    )) {
      const path = this.absoluteResultPath(file.relativePath);
      try {
        if (!(await IOUtils.exists(path))) continue;
        await this.assertFileHash(
          path,
          file.sha256,
          file.size,
          file === entry.formulaCaseFile,
        );
        await IOUtils.remove(path, { ignoreAbsent: true });
      } catch (error) {
        warnings.push({ error: toError(error).message, id: file.relativePath });
      }
    }
  }

  private notifyResultGroupChange(target: AttachmentMaintenanceTarget): void {
    if (!this.onAttachmentChange) return;
    try {
      this.onAttachmentChange(target);
    } catch (error) {
      Zotero.logError(toError(error));
    }
  }

  private v2PayloadPath(operationID: string, relativePath: string): string {
    validateV2PayloadRelativePath(relativePath);
    return PathUtils.join(
      this.operationDirectory(operationID),
      "payload-v2",
      ...relativePath.split("/"),
    );
  }

  private async resolveAttachmentTargets(
    targets: readonly FigureResultMaintenanceTarget[],
    signal?: AbortSignal,
  ): Promise<{
    failed: MaintenanceFailure[];
    targets: AttachmentMaintenanceTarget[];
  }> {
    const resolved = new Map<string, AttachmentMaintenanceTarget>();
    const failed: MaintenanceFailure[] = [];
    let indexed: AttachmentMaintenanceTarget[] | undefined;
    for (const target of targets) {
      throwIfAborted(signal);
      if ("attachmentKey" in target) {
        try {
          assertFigureResultAttachmentIdentity(
            target.libraryID,
            target.attachmentKey,
          );
          resolved.set(`${target.libraryID}/${target.attachmentKey}`, target);
        } catch (error) {
          failed.push({
            error: toError(error).message,
            id: `${target.libraryID}/${target.attachmentKey}`,
          });
        }
        continue;
      }
      if (
        !Number.isInteger(target.libraryID) ||
        target.libraryID < 0 ||
        !isAttachmentKey(target.documentItemKey)
      ) {
        failed.push({
          error: "Document target is invalid",
          id: String(target.documentItemKey),
        });
        continue;
      }
      indexed ??= await this.listIndexedAttachments(signal);
      let matches = 0;
      for (const attachment of indexed) {
        if (attachment.libraryID !== target.libraryID) continue;
        const info = await this.getAttachment(
          attachment.libraryID,
          attachment.attachmentKey,
        );
        if (info?.documentItemKey !== target.documentItemKey) continue;
        resolved.set(
          `${attachment.libraryID}/${attachment.attachmentKey}`,
          attachment,
        );
        matches++;
      }
      if (matches === 0) {
        failed.push({
          error: "Document has no local attachment result directories",
          id: `${target.libraryID}/${target.documentItemKey}`,
        });
      }
    }
    return { failed, targets: [...resolved.values()] };
  }

  private async listIndexedAttachments(
    signal?: AbortSignal,
  ): Promise<AttachmentMaintenanceTarget[]> {
    const targets: AttachmentMaintenanceTarget[] = [];
    if (!(await IOUtils.exists(this.resultsDirectory))) return targets;
    for (const libraryPath of await IOUtils.getChildren(
      this.resultsDirectory,
    )) {
      throwIfAborted(signal);
      const libraryID = parseLibraryID(PathUtils.filename(libraryPath));
      if (libraryID === undefined) continue;
      const stat = await this.safeStat(libraryPath);
      if (stat?.type !== "directory") continue;
      for (const attachmentPath of await IOUtils.getChildren(libraryPath)) {
        const attachmentKey = PathUtils.filename(attachmentPath);
        if (!isAttachmentKey(attachmentKey)) continue;
        const attachmentStat = await this.safeStat(attachmentPath);
        if (attachmentStat?.type !== "directory") continue;
        targets.push({ attachmentKey, libraryID });
      }
    }
    return targets;
  }

  private async readCurrentManifest(
    libraryID: number,
    attachmentKey: string,
  ): Promise<FigureResultManifest> {
    const path = PathUtils.join(
      getFigureResultAttachmentDirectory(
        libraryID,
        attachmentKey,
        this.zoteroDataDirectory,
      ),
      "manifest.json",
    );
    await this.assertSafePath(path);
    if (!(await IOUtils.exists(path))) {
      throw new Error("Attachment result manifest no longer exists");
    }
    return decodeFigureResultManifest(await IOUtils.readUTF8(path), {
      attachmentKey,
      libraryID,
    });
  }

  private async readAttachmentRecycleState(
    libraryID: number,
    attachmentKey: string,
    documentItemKey: string,
    treeFingerprint: string,
  ): Promise<{
    approvedFormulaCount: number;
    manifest: FigureResultManifest;
    stateToken: string;
  }> {
    const directory = getFigureResultAttachmentDirectory(
      libraryID,
      attachmentKey,
      this.zoteroDataDirectory,
    );
    const manifestPath = PathUtils.join(directory, "manifest.json");
    await this.assertSafePath(manifestPath);
    if (!(await IOUtils.exists(manifestPath))) {
      throw new Error("Attachment result manifest no longer exists");
    }
    const manifestSource = await IOUtils.readUTF8(manifestPath);
    const manifest = decodeFigureResultManifest(manifestSource, {
      attachmentKey,
      libraryID,
    });
    const caseDirectory = PathUtils.join(directory, "formula-cases");
    const knownResultIDs = new Set(
      manifest.results
        .filter(({ kind }) => kind === "formula")
        .map(({ id }) => id),
    );
    let approvedFormulaCount = 0;
    const caseSources: Array<readonly [string, string]> = [];
    if (await IOUtils.exists(caseDirectory)) {
      const paths = await IOUtils.getChildren(caseDirectory);
      paths.sort((first, second) =>
        PathUtils.filename(first).localeCompare(PathUtils.filename(second)),
      );
      for (const path of paths) {
        const filename = PathUtils.filename(path);
        const match = /^([a-z0-9][a-z0-9-]{0,127})\.json$/.exec(filename);
        if (!match) continue;
        const source = await IOUtils.readUTF8(path);
        caseSources.push([filename, source]);
        try {
          const formulaCase = decodeFormulaCase(source, match[1]);
          if (isFormulaCaseHumanApproved(formulaCase)) {
            approvedFormulaCount++;
          }
        } catch (error) {
          if (knownResultIDs.has(match[1])) throw error;
        }
      }
    }
    return {
      approvedFormulaCount,
      manifest,
      stateToken: JSON.stringify({
        caseSources,
        documentItemKey,
        manifestSource,
        treeFingerprint,
      }),
    };
  }

  private async scanRecycleBin(signal?: AbortSignal): Promise<RecycleScan> {
    const diagnostics: StorageDiagnostic[] = [];
    const operations: RecycleOperationInventory[] = [];
    let bytes = 0;
    if (!(await IOUtils.exists(this.recycleDirectory))) {
      return {
        diagnostics,
        inventory: { bytes: 0, operationCount: 0, operations: [] },
      };
    }
    await this.assertSafePath(this.recycleDirectory);
    for (const operationPath of await IOUtils.getChildren(
      this.recycleDirectory,
    )) {
      throwIfAborted(signal);
      const operationID = PathUtils.filename(operationPath);
      const tree = await this.tryScanTree(
        operationPath,
        `recycle/${operationID}`,
        diagnostics,
        signal,
      );
      bytes += tree?.bytes ?? 0;
      try {
        assertFigureResultRecycleOperationID(operationID);
        const operation = await this.readRecycleOperation(operationID);
        const resultEntries =
          operation.schemaVersion === 2
            ? operation.groups.flatMap(({ entries }) => entries)
            : [];
        operations.push({
          approvedFormulaCount:
            operation.schemaVersion === 2
              ? resultEntries.filter(({ approvedFormula }) => approvedFormula)
                  .length
              : operation.entries.reduce(
                  (sum, entry) => sum + entry.approvedFormulaCount,
                  0,
                ),
          attachmentCount:
            operation.schemaVersion === 2
              ? operation.groups.length
              : new Set(
                  operation.entries.map(
                    ({ attachmentKey, libraryID }) =>
                      `${libraryID}/${attachmentKey}`,
                  ),
                ).size,
          bytes:
            operation.schemaVersion === 2
              ? resultEntries.reduce(
                  (sum, entry) =>
                    sum + entry.image.size + (entry.formulaCaseFile?.size ?? 0),
                  0,
                )
              : operation.entries.reduce((sum, entry) => sum + entry.bytes, 0),
          createdAt: operation.createdAt,
          expiresAt: operation.expiresAt,
          kind:
            operation.schemaVersion === 2
              ? "result-batch"
              : "legacy-maintenance",
          operationID,
          recoverableEntryCount: await this.countRecoverableEntries(operation),
          resultCount: operation.schemaVersion === 2 ? resultEntries.length : 0,
        });
      } catch (error) {
        diagnostics.push(
          diagnostic(
            isUnsafePathError(error)
              ? "unsafe-path"
              : "invalid-recycle-operation",
            `recycle/${operationID}`,
            toError(error).message,
          ),
        );
      }
    }
    operations.sort((first, second) =>
      first.createdAt.localeCompare(second.createdAt),
    );
    return {
      diagnostics,
      inventory: { bytes, operationCount: operations.length, operations },
    };
  }

  private async restoreResultRecycleOperation(
    operation: RecycleOperationManifestV2,
  ): Promise<RestoreReport> {
    const conflicts: RestoreReport["conflicts"] = [];
    const failed: MaintenanceFailure[] = [];
    let bytes = 0;
    let restored = 0;
    let currentOperation = operation;
    for (const originalGroup of operation.groups) {
      const identity = {
        attachmentKey: originalGroup.attachmentKey,
        libraryID: originalGroup.libraryID,
      };
      const releaseLease = await acquireFigureResultAttachmentOperationLease(
        identity.libraryID,
        identity.attachmentKey,
        undefined,
        this.zoteroDataDirectory,
      );
      try {
        const release = await acquireFigureResultAttachmentLock(
          identity.libraryID,
          identity.attachmentKey,
          undefined,
          this.zoteroDataDirectory,
        );
        try {
          const info = await this.getAttachment(
            identity.libraryID,
            identity.attachmentKey,
          );
          if (!info || info.documentItemKey !== originalGroup.documentItemKey) {
            for (const entry of originalGroup.entries) {
              conflicts.push({
                reason: "destination-exists",
                relativePath: entry.image.relativePath,
              });
            }
            continue;
          }
          const manifestPath = PathUtils.join(
            getFigureResultAttachmentDirectory(
              identity.libraryID,
              identity.attachmentKey,
              this.zoteroDataDirectory,
            ),
            "manifest.json",
          );
          const source = await IOUtils.readUTF8(manifestPath);
          const manifest = decodeFigureResultManifest(source, identity);
          const resultsByID = new Map(
            manifest.results.map((result) => [result.id, result]),
          );
          const restoreEntries: RecycleResultEntryV2[] = [];
          const completedEntries: RecycleResultEntryV2[] = [];
          for (const entry of originalGroup.entries) {
            try {
              const existing = resultsByID.get(entry.resultID);
              const manifestMetadataConflict =
                this.resultEntryHasManifestConflict(source, entry);
              if (existing) {
                if (
                  !manifestMetadataConflict &&
                  (await this.resultEntryAlreadyRestored(
                    source,
                    manifest,
                    entry,
                  ))
                ) {
                  completedEntries.push(entry);
                } else {
                  conflicts.push({
                    reason: "destination-exists",
                    relativePath: entry.image.relativePath,
                  });
                }
                continue;
              }
              await this.assertV2Payload(entry, operation.operationID);
              if (manifestMetadataConflict) {
                conflicts.push({
                  reason: "destination-exists",
                  relativePath: entry.image.relativePath,
                });
                continue;
              }
              if (await this.resultEntryHasArtifactConflict(entry)) {
                conflicts.push({
                  reason: "destination-exists",
                  relativePath: entry.image.relativePath,
                });
                continue;
              }
              restoreEntries.push(entry);
            } catch (error) {
              failed.push({
                error: toError(error).message,
                id: entry.resultID,
              });
            }
          }
          if (restoreEntries.length > 0) {
            const restoredManifest = addEntriesToManifest(
              manifest,
              source,
              restoreEntries,
              new Date(this.now()).toISOString(),
            );
            const group: RecycleAttachmentGroupV2 = {
              ...originalGroup,
              state: "restoring",
              transition: {
                afterManifestSha256: await sha256Text(
                  serializeFigureResultManifest(restoredManifest),
                ),
                beforeManifestSha256: await sha256Text(source),
                kind: "restore",
              },
            };
            currentOperation = replaceV2Group(currentOperation, group);
            await this.writeRecycleOperation(currentOperation);
            for (const entry of restoreEntries) {
              await this.restoreResultArtifacts(operation.operationID, entry);
            }
            await this.writeLiveManifest(identity, restoredManifest);
            restored += restoreEntries.length;
            bytes += restoreEntries.reduce(
              (sum, entry) =>
                sum + entry.image.size + (entry.formulaCaseFile?.size ?? 0),
              0,
            );
            completedEntries.push(...restoreEntries);
            this.notifyResultGroupChange(identity);
          }
          if (completedEntries.length > 0) {
            for (const entry of completedEntries) {
              await this.removeV2EntryPayload(operation.operationID, entry);
            }
            const remaining = originalGroup.entries.filter(
              (entry) =>
                !completedEntries.some(
                  (completed) => completed.resultID === entry.resultID,
                ),
            );
            currentOperation = remaining.length
              ? replaceV2Group(currentOperation, {
                  ...originalGroup,
                  entries: remaining,
                  state: "quarantined",
                  transition: undefined,
                })
              : removeV2Group(currentOperation, originalGroup);
            if (currentOperation.groups.length > 0) {
              await this.writeRecycleOperation(currentOperation);
            }
          }
        } finally {
          release();
        }
      } catch (error) {
        failed.push({
          error: toError(error).message,
          id: `${identity.libraryID}/${identity.attachmentKey}`,
        });
      } finally {
        releaseLease();
      }
    }
    let complete =
      currentOperation.groups.length === 0 &&
      conflicts.length === 0 &&
      failed.length === 0;
    if (currentOperation.groups.length === 0) {
      try {
        await this.removeRecycleOperation(currentOperation);
      } catch (error) {
        failed.push({
          error: toError(error).message,
          id: operation.operationID,
        });
        complete = false;
      }
    }
    if (restored > 0) this.latestScan = undefined;
    return {
      bytes,
      complete,
      conflicts,
      failed,
      operationID: operation.operationID,
      restored,
    };
  }

  private async recoverResultRecycleOperation(
    operation: RecycleOperationManifestV2,
  ): Promise<RecycleOperationManifestV2 | undefined> {
    let current = operation;
    for (const group of operation.groups) {
      if (group.state === "quarantined") {
        for (const entry of group.entries) {
          await this.assertV2Payload(entry, operation.operationID);
        }
        await this.retryResultRecycleResidualCleanup(group);
        continue;
      }
      if (!group.transition) {
        throw new Error(
          "Result recycle transaction has no transition evidence",
        );
      }
      const liveHash = await this.getGroupLiveManifestHash(group);
      const { afterManifestSha256: after, beforeManifestSha256: before } =
        group.transition;
      if (group.state === "prepared" && liveHash === before) {
        await this.removeV2GroupPayload(operation.operationID, group);
        current = removeV2Group(current, group);
      } else if (group.state === "prepared" && liveHash === after) {
        current = replaceV2Group(current, {
          ...group,
          state: "quarantined",
        });
        await this.retryResultRecycleResidualCleanup(group);
      } else if (group.state === "restoring" && liveHash === before) {
        current = replaceV2Group(current, {
          ...group,
          state: "quarantined",
          transition: undefined,
        });
      } else if (group.state === "restoring" && liveHash === after) {
        const remaining = await this.finishRecoveredResultRestore(
          operation.operationID,
          group,
        );
        current = remaining.length
          ? replaceV2Group(current, {
              ...group,
              entries: remaining,
              state: "quarantined",
              transition: undefined,
            })
          : removeV2Group(current, group);
      } else {
        throw new Error("Result recycle transaction has mixed manifest state");
      }
      if (current.groups.length > 0) await this.writeRecycleOperation(current);
    }
    if (current.groups.length === 0) await this.removeRecycleOperation(current);
    return current.groups.length > 0 ? current : undefined;
  }

  private async retryResultRecycleResidualCleanup(
    group: RecycleAttachmentGroupV2,
  ): Promise<void> {
    const warnings: MaintenanceFailure[] = [];
    for (const entry of group.entries) {
      await this.removeLiveResultArtifacts(entry, warnings);
    }
    for (const warning of warnings) {
      Zotero.logError(
        new Error(`Recycle residual cleanup deferred: ${warning.id}`),
      );
    }
  }

  private async finishRecoveredResultRestore(
    operationID: string,
    group: RecycleAttachmentGroupV2,
  ): Promise<RecycleResultEntryV2[]> {
    const manifestPath = PathUtils.join(
      getFigureResultAttachmentDirectory(
        group.libraryID,
        group.attachmentKey,
        this.zoteroDataDirectory,
      ),
      "manifest.json",
    );
    const source = await IOUtils.readUTF8(manifestPath);
    const manifest = decodeFigureResultManifest(source, group);
    const resultsByID = new Map(
      manifest.results.map((result) => [result.id, result]),
    );
    const remaining: RecycleResultEntryV2[] = [];
    for (const entry of group.entries) {
      const existing = resultsByID.get(entry.resultID);
      if (
        existing &&
        !this.resultEntryHasManifestConflict(source, entry) &&
        (await this.resultEntryAlreadyRestored(source, manifest, entry))
      ) {
        await this.removeV2EntryPayload(operationID, entry);
      } else {
        await this.assertV2Payload(entry, operationID);
        remaining.push(entry);
      }
    }
    return remaining;
  }

  private async getGroupLiveManifestHash(
    group: RecycleAttachmentGroupV2,
  ): Promise<string> {
    const path = PathUtils.join(
      getFigureResultAttachmentDirectory(
        group.libraryID,
        group.attachmentKey,
        this.zoteroDataDirectory,
      ),
      "manifest.json",
    );
    return sha256Text(await IOUtils.readUTF8(path));
  }

  private async assertV2Payload(
    entry: RecycleResultEntryV2,
    operationID: string,
  ): Promise<void> {
    await this.assertFileHash(
      this.v2PayloadPath(operationID, entry.image.payloadRelativePath),
      entry.image.sha256,
      entry.image.size,
      false,
    );
    if (entry.formulaCaseFile) {
      await this.assertFileHash(
        this.v2PayloadPath(
          operationID,
          entry.formulaCaseFile.payloadRelativePath,
        ),
        entry.formulaCaseFile.sha256,
        entry.formulaCaseFile.size,
        true,
      );
    }
  }

  private async assertResultRecycleOperationPayload(
    operation: RecycleOperationManifestV2,
  ): Promise<void> {
    for (const entry of operation.groups.flatMap(({ entries }) => entries)) {
      await this.assertV2Payload(entry, operation.operationID);
    }
  }

  private resultEntryHasManifestConflict(
    manifestSource: string,
    entry: RecycleResultEntryV2,
  ): boolean {
    try {
      const rawMetadata = parseRawManifestMetadata(manifestSource);
      if (
        Object.prototype.hasOwnProperty.call(
          rawMetadata.imageCache,
          entry.resultID,
        ) &&
        stableStringify(
          readRawResultImageCache(rawMetadata, entry.resultID),
        ) !== stableStringify(entry.imageCache)
      ) {
        return true;
      }
      return (
        Object.prototype.hasOwnProperty.call(
          rawMetadata.translations,
          entry.resultID,
        ) &&
        stableStringify(
          readRawResultTranslations(rawMetadata, entry.resultID),
        ) !== stableStringify(entry.translations)
      );
    } catch {
      return true;
    }
  }

  private async resultEntryAlreadyRestored(
    manifestSource: string,
    manifest: FigureResultManifest,
    entry: RecycleResultEntryV2,
  ): Promise<boolean> {
    const record = manifest.results.find(({ id }) => id === entry.resultID);
    const rawMetadata = parseRawManifestMetadata(manifestSource);
    if (
      stableStringify(record) !== stableStringify(entry.record) ||
      stableStringify(readRawResultImageCache(rawMetadata, entry.resultID)) !==
        stableStringify(entry.imageCache) ||
      stableStringify(
        readRawResultTranslations(rawMetadata, entry.resultID),
      ) !== stableStringify(entry.translations)
    ) {
      return false;
    }
    return !(await this.resultEntryHasArtifactConflict(entry, true));
  }

  private async resultEntryHasArtifactConflict(
    entry: RecycleResultEntryV2,
    requireExisting = false,
  ): Promise<boolean> {
    for (const file of [entry.image, entry.formulaCaseFile].filter(
      (candidate): candidate is NonNullable<typeof candidate> =>
        candidate !== undefined,
    )) {
      const path = this.absoluteResultPath(file.relativePath);
      if (!(await IOUtils.exists(path))) {
        if (requireExisting) return true;
        continue;
      }
      try {
        await this.assertFileHash(
          path,
          file.sha256,
          file.size,
          file === entry.formulaCaseFile,
        );
      } catch {
        return true;
      }
    }
    if (entry.record.kind === "formula" && !entry.formulaCaseFile) {
      const casePath = this.absoluteResultPath(
        `results/${entry.libraryID}/${entry.attachmentKey}/formula-cases/${entry.resultID}.json`,
      );
      if (await IOUtils.exists(casePath)) return true;
    }
    return false;
  }

  private async restoreResultArtifacts(
    operationID: string,
    entry: RecycleResultEntryV2,
  ): Promise<void> {
    for (const file of [entry.image, entry.formulaCaseFile].filter(
      (candidate): candidate is NonNullable<typeof candidate> =>
        candidate !== undefined,
    )) {
      const destination = this.absoluteResultPath(file.relativePath);
      if (await IOUtils.exists(destination)) continue;
      await this.copyPayloadFile(
        this.v2PayloadPath(operationID, file.payloadRelativePath),
        destination,
        file.sha256,
        file.size,
        file === entry.formulaCaseFile,
      );
    }
  }

  private async removeV2EntryPayload(
    operationID: string,
    entry: RecycleResultEntryV2,
  ): Promise<void> {
    const directory = pathParent(
      this.v2PayloadPath(operationID, entry.image.payloadRelativePath),
    );
    if (directory) {
      await IOUtils.remove(directory, { ignoreAbsent: true, recursive: true });
    }
  }

  private async removeV2GroupPayload(
    operationID: string,
    group: RecycleAttachmentGroupV2,
  ): Promise<void> {
    for (const entry of group.entries) {
      await this.removeV2EntryPayload(operationID, entry);
    }
  }

  private async purgeOperations(
    operationIDs: readonly string[],
  ): Promise<CleanupReport> {
    const failed: MaintenanceFailure[] = [];
    let bytes = 0;
    let purged = 0;
    let approvedFormulaCount = 0;
    for (const operationID of operationIDs) {
      let release: (() => void) | undefined;
      try {
        release = await acquireFigureResultRecycleOperationLock(
          operationID,
          undefined,
          this.zoteroDataDirectory,
        );
        const operation = await this.readRecycleOperation(operationID);
        const directory = this.operationDirectory(operationID);
        await this.assertSafePath(directory);
        const tree = await this.scanTree(directory, `recycle/${operationID}`);
        await this.removeRecycleOperation(operation);
        bytes += tree.bytes;
        approvedFormulaCount +=
          operation.schemaVersion === 2
            ? operation.groups
                .flatMap(({ entries }) => entries)
                .filter(({ approvedFormula }) => approvedFormula).length
            : operation.entries.reduce(
                (sum, entry) => sum + entry.approvedFormulaCount,
                0,
              );
        purged++;
      } catch (error) {
        failed.push({ error: toError(error).message, id: operationID });
      } finally {
        release?.();
      }
    }
    return {
      approvedFormulaCount,
      bytes,
      failed,
      purged,
      quarantined: 0,
      requested: operationIDs.length,
      skipped: Math.max(0, operationIDs.length - purged - failed.length),
    };
  }

  private async reserveOperationID(): Promise<string> {
    await IOUtils.makeDirectory(this.recycleDirectory, {
      createAncestors: true,
      ignoreExisting: true,
    });
    await this.assertSafePath(this.recycleDirectory);
    for (let attempt = 0; attempt < 10; attempt++) {
      const operationID = this.createOperationID();
      assertFigureResultRecycleOperationID(operationID);
      const directory = this.operationDirectory(operationID);
      if (await IOUtils.exists(directory)) continue;
      try {
        await IOUtils.makeDirectory(directory, {
          createAncestors: true,
          ignoreExisting: false,
        });
        return operationID;
      } catch (error) {
        if (!(await IOUtils.exists(directory))) throw error;
      }
    }
    throw new Error("Could not allocate a unique recycle operation ID");
  }

  /**
   * Deletes payload children before operation.json. If removing the final
   * directory fails after its manifest was removed, the manifest is recreated
   * so the next startup can recognize and retry the same valid operation.
   */
  private async removeRecycleOperation(
    operation: RecycleOperationManifest,
  ): Promise<void> {
    const directory = this.operationDirectory(operation.operationID);
    if (!(await IOUtils.exists(directory))) return;
    await this.assertSafePath(directory);
    const manifestPath = PathUtils.join(directory, "operation.json");
    for (const child of await IOUtils.getChildren(directory)) {
      if (canonicalPath(child) === canonicalPath(manifestPath)) continue;
      await this.assertSafePath(child);
      await IOUtils.remove(child, { ignoreAbsent: true, recursive: true });
    }
    let removedManifest = false;
    try {
      await IOUtils.remove(manifestPath, { ignoreAbsent: true });
      removedManifest = true;
      await IOUtils.remove(directory, { ignoreAbsent: true });
    } catch (error) {
      if (removedManifest && (await IOUtils.exists(directory))) {
        try {
          await this.writeRecycleOperation(operation);
        } catch {
          // Preserve the original cleanup error; the surviving directory is
          // still diagnosed on the next inspection if metadata recreation also
          // failed.
        }
      }
      throw error;
    }
  }

  private async writeRecycleOperation(
    operation: RecycleOperationManifest,
  ): Promise<void> {
    validateRecycleOperation(operation, operation.operationID);
    if (operation.schemaVersion === 2) {
      await validateRecycleOperationV2StateTokens(operation);
    }
    const directory = this.operationDirectory(operation.operationID);
    await IOUtils.makeDirectory(directory, {
      createAncestors: true,
      ignoreExisting: true,
    });
    await this.assertSafePath(directory);
    const path = PathUtils.join(directory, "operation.json");
    const temporaryPath = `${path}.part-${createRecordID("write")}`;
    try {
      await IOUtils.writeUTF8(
        temporaryPath,
        JSON.stringify(operation, null, 2),
      );
      await IOUtils.move(temporaryPath, path, { noOverwrite: false });
    } finally {
      await IOUtils.remove(temporaryPath, { ignoreAbsent: true });
    }
  }

  private async readRecycleOperation(
    operationID: string,
  ): Promise<RecycleOperationManifest> {
    assertFigureResultRecycleOperationID(operationID);
    const directory = this.operationDirectory(operationID);
    await this.assertSafePath(directory);
    const path = PathUtils.join(directory, "operation.json");
    if (!(await IOUtils.exists(path))) {
      throw new Error("Recycle operation manifest does not exist");
    }
    let parsed: unknown;
    try {
      parsed = JSON.parse(await IOUtils.readUTF8(path)) as unknown;
    } catch (error) {
      throw new Error(
        `Recycle operation manifest is invalid: ${toError(error).message}`,
      );
    }
    validateRecycleOperation(parsed, operationID);
    if (parsed.schemaVersion === 2) {
      await validateRecycleOperationV2StateTokens(parsed);
    }
    return parsed;
  }

  private async listRecycleOperationIDs(): Promise<string[]> {
    if (!(await IOUtils.exists(this.recycleDirectory))) return [];
    await this.assertSafePath(this.recycleDirectory);
    const ids: string[] = [];
    for (const path of await IOUtils.getChildren(this.recycleDirectory)) {
      const id = PathUtils.filename(path);
      try {
        assertFigureResultRecycleOperationID(id);
        const stat = await IOUtils.stat(path);
        if (stat.type === "directory") ids.push(id);
      } catch {
        // Unknown recycle entries are diagnostic-only and never purged.
      }
    }
    return ids.sort();
  }

  private async countRecoverableEntries(
    operation: RecycleOperationManifest,
  ): Promise<number> {
    if (operation.schemaVersion === 2) {
      await this.assertResultRecycleOperationPayload(operation);
      return operation.groups.reduce(
        (count, { entries }) => count + entries.length,
        0,
      );
    }
    return (await this.listRecoverableEntries(operation)).length;
  }

  private async listRecoverableEntries(
    operation: RecycleOperationManifestV1,
  ): Promise<RecycleOperationEntry[]> {
    const entries: RecycleOperationEntry[] = [];
    for (const entry of operation.entries) {
      if (
        await IOUtils.exists(
          this.payloadPath(operation.operationID, entry.relativePath),
        )
      ) {
        entries.push(entry);
      }
    }
    return entries;
  }

  private async assertPayloadEvidence(
    payloadPath: string,
    entry: RecycleOperationEntry,
  ): Promise<void> {
    const tree = await this.scanTree(payloadPath, entry.relativePath);
    if (tree.bytes !== entry.bytes) {
      throw new UnsafeStoragePathError(
        "Recycle payload changed after it was quarantined",
      );
    }
    if (entry.kind === "attachment" || entry.kind === "orphaned-attachment") {
      if (tree.lastModified !== entry.lastModified) {
        throw new UnsafeStoragePathError(
          "Recycle payload changed after it was quarantined",
        );
      }
      return;
    }
    const stat = await IOUtils.stat(payloadPath);
    if (
      normalizeSize(stat.size) !== entry.statSize ||
      normalizeTime(stat.lastModified) !== entry.lastModified
    ) {
      throw new UnsafeStoragePathError(
        "Recycle payload changed after it was quarantined",
      );
    }
  }

  private operationDirectory(operationID: string): string {
    assertFigureResultRecycleOperationID(operationID);
    return PathUtils.join(this.recycleDirectory, operationID);
  }

  private payloadPath(operationID: string, relativePath: string): string {
    validateResultRelativePath(relativePath);
    const path = PathUtils.join(
      this.operationDirectory(operationID),
      "payload",
      ...relativePath.split("/"),
    );
    assertContainedPath(this.operationDirectory(operationID), path);
    return path;
  }

  private absoluteResultPath(relativePath: string): string {
    validateResultRelativePath(relativePath);
    const path = PathUtils.join(this.dataDirectory, ...relativePath.split("/"));
    assertContainedPath(this.dataDirectory, path);
    return path;
  }

  private async scanTree(
    path: string,
    relativePath: string,
    signal?: AbortSignal,
  ): Promise<ScannedTree> {
    const files: ScannedFile[] = [];
    const directories: ScannedDirectory[] = [];
    const visit = async (current: string, relative: string): Promise<void> => {
      throwIfAborted(signal);
      await this.assertSafePath(current);
      const stat = await IOUtils.stat(current);
      if (stat.type !== "directory") {
        files.push({
          absolutePath: current,
          lastModified: normalizeTime(stat.lastModified),
          relativePath: relative,
          size: normalizeSize(stat.size),
        });
        return;
      }
      if (current !== path) {
        directories.push({ absolutePath: current, relativePath: relative });
      }
      for (const child of await IOUtils.getChildren(current)) {
        const name = PathUtils.filename(child);
        if (!name || name === "." || name === ".." || /[\\/\0]/.test(name)) {
          throw new UnsafeStoragePathError(
            "Directory returned an unsafe child path",
          );
        }
        assertContainedPath(path, child);
        await visit(child, `${relative}/${name}`);
      }
    };
    await visit(path, relativePath);
    files.sort((first, second) =>
      first.relativePath.localeCompare(second.relativePath),
    );
    return {
      bytes: files.reduce((sum, file) => sum + file.size, 0),
      directories,
      files,
      fingerprint: files.map(fileFingerprint).join("|"),
      lastModified: files.reduce(
        (latest, file) => Math.max(latest, file.lastModified),
        normalizeTime((await IOUtils.stat(path)).lastModified),
      ),
    };
  }

  private async tryScanTree(
    path: string,
    relativePath: string,
    diagnostics: StorageDiagnostic[],
    signal?: AbortSignal,
  ): Promise<ScannedTree | undefined> {
    try {
      return await this.scanTree(path, relativePath, signal);
    } catch (error) {
      if (signal?.aborted) throw error;
      diagnostics.push(
        diagnostic(
          isUnsafePathError(error) ? "unsafe-path" : "inaccessible-path",
          relativePath,
          toError(error).message,
        ),
      );
      return undefined;
    }
  }

  private async safeStat(path: string): Promise<FileInfo | undefined> {
    try {
      await this.assertSafePath(path);
      return await IOUtils.stat(path);
    } catch {
      return undefined;
    }
  }

  private async assertSafePath(path: string): Promise<void> {
    assertContainedPath(this.dataDirectory, path, true);
    if (this.isPathSafe && !(await this.isPathSafe(path))) {
      throw new UnsafeStoragePathError(
        "Storage path is a symbolic link or reparse point",
      );
    }
    const fileAPI = (
      Zotero as typeof Zotero & {
        File?: { pathToFile?(path: string): nsIFile };
      }
    ).File;
    if (!fileAPI?.pathToFile) return;
    let current: string | null = path;
    const root = canonicalPath(this.dataDirectory);
    while (current && canonicalPath(current).startsWith(root)) {
      if (await IOUtils.exists(current)) {
        const file = fileAPI.pathToFile(current);
        if (file.isSymlink()) {
          throw new UnsafeStoragePathError(
            "Storage path is a symbolic link or reparse point",
          );
        }
      }
      if (canonicalPath(current) === root) break;
      current = pathParent(current);
    }
  }

  private async assertSafePathParent(path: string): Promise<void> {
    let current = pathParent(path);
    while (current && !(await IOUtils.exists(current))) {
      if (canonicalPath(current) === canonicalPath(this.dataDirectory)) break;
      current = pathParent(current);
    }
    if (!current)
      throw new UnsafeStoragePathError("Storage path has no safe parent");
    await this.assertSafePath(current);
  }
}

class UnsafeStoragePathError extends Error {
  constructor(message: string) {
    super(message);
    this.name = "UnsafeStoragePathError";
  }
}

async function getZoteroAttachmentInfo(
  libraryID: number,
  attachmentKey: string,
): Promise<FigureResultAttachmentInfo | undefined> {
  const item = await Zotero.Items.getByLibraryAndKeyAsync(
    libraryID,
    attachmentKey,
  );
  if (!item || item.libraryID !== libraryID || item.key !== attachmentKey) {
    return undefined;
  }
  if (typeof item.isAttachment === "function" && !item.isAttachment()) {
    return undefined;
  }
  // Deleted items intentionally remain valid: a Zotero trash entry still owns
  // its Formula Forge data until Zotero permanently removes the item.
  const parent = item.parentItem;
  const document = parent || item;
  return {
    attachmentKey,
    attachmentTitle: getItemTitle(item, attachmentKey),
    documentItemKey: document.key,
    documentTitle: getItemTitle(document, document.key),
    libraryID,
  };
}

function getItemTitle(item: Zotero.Item, fallback: string): string {
  try {
    const title = item.getField("title");
    return typeof title === "string" && title.trim() ? title.trim() : fallback;
  } catch {
    return fallback;
  }
}

function fallbackAttachmentInfo(
  libraryID: number,
  attachmentKey: string,
): FigureResultAttachmentInfo {
  return {
    attachmentKey,
    attachmentTitle: attachmentKey,
    documentItemKey: attachmentKey,
    documentTitle: attachmentKey,
    libraryID,
  };
}

function validateRecycleOperation(
  value: unknown,
  expectedOperationID: string,
): asserts value is RecycleOperationManifest {
  if (!isObjectRecord(value)) {
    throw new Error("Recycle operation manifest has an invalid structure");
  }
  if (
    value.schemaVersion !== FIGURE_RESULT_RECYCLE_SCHEMA_VERSION &&
    value.schemaVersion !== FIGURE_RESULT_RECYCLE_BATCH_SCHEMA_VERSION
  ) {
    throw new Error("Recycle operation manifest has an unsupported schema");
  }
  if (value.operationID !== expectedOperationID) {
    throw new Error(
      "Recycle operation manifest owner does not match its directory",
    );
  }
  assertFigureResultRecycleOperationID(expectedOperationID);
  if (
    typeof value.createdAt !== "string" ||
    !Number.isFinite(Date.parse(value.createdAt)) ||
    typeof value.expiresAt !== "string" ||
    !Number.isFinite(Date.parse(value.expiresAt)) ||
    Date.parse(value.expiresAt) - Date.parse(value.createdAt) !==
      FIGURE_RESULT_RECYCLE_RETENTION_MS ||
    (value.schemaVersion === 1
      ? !Array.isArray(value.entries)
      : !Array.isArray(value.groups))
  ) {
    throw new Error(
      "Recycle operation manifest has invalid timestamps or entries",
    );
  }
  if (value.schemaVersion === 2) {
    validateRecycleOperationV2(value);
    return;
  }
  const relativePaths = new Set<string>();
  for (const candidate of value.entries as unknown[]) {
    if (!isObjectRecord(candidate)) {
      throw new Error("Recycle operation contains an invalid entry");
    }
    const libraryID = candidate.libraryID;
    const attachmentKey = candidate.attachmentKey;
    if (typeof attachmentKey !== "string") {
      throw new Error("Recycle operation entry has an invalid attachment key");
    }
    assertFigureResultAttachmentIdentity(libraryID as number, attachmentKey);
    if (
      typeof candidate.relativePath !== "string" ||
      typeof candidate.sourceID !== "string" ||
      !candidate.sourceID ||
      candidate.sourceID.length > 512 ||
      typeof candidate.kind !== "string" ||
      !isRecycleEntryKind(candidate.kind) ||
      !isFiniteNonNegative(candidate.bytes) ||
      !isFiniteNonNegative(candidate.lastModified) ||
      !isFiniteNonNegative(candidate.statSize) ||
      !isNonNegativeInteger(candidate.approvedFormulaCount)
    ) {
      throw new Error("Recycle operation contains invalid entry metadata");
    }
    const relativePath = candidate.relativePath;
    if (
      candidate.documentItemKey !== undefined &&
      (typeof candidate.documentItemKey !== "string" ||
        !isAttachmentKey(candidate.documentItemKey))
    ) {
      throw new Error("Recycle operation entry has an invalid document owner");
    }
    validateResultRelativePath(relativePath);
    const [root, library, key, ...tail] = relativePath.split("/");
    if (
      root !== "results" ||
      library !== String(libraryID) ||
      key !== attachmentKey ||
      ((candidate.kind === "attachment" ||
        candidate.kind === "orphaned-attachment") &&
        tail.length !== 0)
    ) {
      throw new Error("Recycle operation entry path does not match its owner");
    }
    if (
      (candidate.kind === "unreferenced-image" &&
        !/^images\/[a-z0-9][a-z0-9-]{0,127}\.png$/.test(tail.join("/"))) ||
      (candidate.kind === "unreferenced-formula-case" &&
        !/^formula-cases\/[a-z0-9][a-z0-9-]{0,127}\.json$/.test(
          tail.join("/"),
        )) ||
      (candidate.kind === "stale-temporary" &&
        (tail.length === 0 || !TEMPORARY_FILE_PATTERN.test(tail.join("/"))))
    ) {
      throw new Error("Recycle operation entry kind does not match its path");
    }
    if (
      [...relativePaths].some(
        (existing) =>
          existing === relativePath ||
          existing.startsWith(`${relativePath}/`) ||
          relativePath.startsWith(`${existing}/`),
      )
    ) {
      throw new Error("Recycle operation contains overlapping entry paths");
    }
    relativePaths.add(relativePath);
  }
}

function validateRecycleOperationV2(value: Record<string, unknown>): void {
  if (
    value.operationKind !== "result-batch" ||
    !Array.isArray(value.groups) ||
    value.groups.length === 0
  ) {
    throw new Error("Result recycle operation has an invalid kind or groups");
  }
  const owners = new Set<string>();
  let resultCount = 0;
  for (const candidate of value.groups) {
    if (
      !isObjectRecord(candidate) ||
      !Array.isArray(candidate.entries) ||
      candidate.entries.length === 0
    ) {
      throw new Error("Result recycle operation contains an invalid group");
    }
    const attachmentKey = candidate.attachmentKey;
    const libraryID = candidate.libraryID;
    if (typeof attachmentKey !== "string") {
      throw new Error("Result recycle group has an invalid attachment key");
    }
    assertFigureResultAttachmentIdentity(libraryID as number, attachmentKey);
    if (
      typeof candidate.documentItemKey !== "string" ||
      !isAttachmentKey(candidate.documentItemKey) ||
      (candidate.state !== "prepared" &&
        candidate.state !== "quarantined" &&
        candidate.state !== "restoring")
    ) {
      throw new Error("Result recycle group metadata is invalid");
    }
    const owner = `${libraryID}/${attachmentKey}`;
    if (owners.has(owner))
      throw new Error("Result recycle owner is duplicated");
    owners.add(owner);
    if (candidate.transition !== undefined) {
      if (
        !isObjectRecord(candidate.transition) ||
        (candidate.transition.kind !== "quarantine" &&
          candidate.transition.kind !== "restore") ||
        !isSha256(candidate.transition.beforeManifestSha256) ||
        !isSha256(candidate.transition.afterManifestSha256) ||
        candidate.transition.beforeManifestSha256 ===
          candidate.transition.afterManifestSha256
      ) {
        throw new Error("Result recycle transition evidence is invalid");
      }
    }
    const transitionKind = isObjectRecord(candidate.transition)
      ? candidate.transition.kind
      : undefined;
    if (
      (candidate.state === "prepared" && transitionKind !== "quarantine") ||
      (candidate.state === "restoring" && transitionKind !== "restore") ||
      (candidate.state === "quarantined" &&
        transitionKind !== undefined &&
        transitionKind !== "quarantine")
    ) {
      throw new Error("Result recycle transition does not match its state");
    }
    const ids = new Set<string>();
    for (const entry of candidate.entries) {
      if (!isObjectRecord(entry)) {
        throw new Error("Result recycle operation contains an invalid entry");
      }
      if (
        entry.libraryID !== libraryID ||
        entry.attachmentKey !== attachmentKey ||
        entry.documentItemKey !== candidate.documentItemKey ||
        typeof entry.resultID !== "string" ||
        !RESULT_ID_PATTERN.test(entry.resultID) ||
        ids.has(entry.resultID) ||
        typeof entry.approvedFormula !== "boolean" ||
        !isSha256(entry.stateToken) ||
        !isObjectRecord(entry.record) ||
        entry.record.id !== entry.resultID ||
        !isObjectRecord(entry.image)
      ) {
        throw new Error("Result recycle entry metadata is invalid");
      }
      validateV2File(
        entry.image,
        libraryID as number,
        attachmentKey,
        entry.resultID,
        "image",
      );
      if (entry.formulaCaseFile !== undefined) {
        if (!isObjectRecord(entry.formulaCaseFile)) {
          throw new Error("Result recycle formula case file is invalid");
        }
        validateV2File(
          entry.formulaCaseFile,
          libraryID as number,
          attachmentKey,
          entry.resultID,
          "formula-case",
        );
      }
      const entryMetadata: RawResultManifestMetadata = {
        imageCache:
          entry.imageCache === undefined
            ? {}
            : { [entry.resultID]: entry.imageCache },
        translations:
          entry.translations === undefined
            ? {}
            : { [entry.resultID]: entry.translations },
      };
      if (
        stableStringify(
          readRawResultImageCache(entryMetadata, entry.resultID),
        ) !== stableStringify(entry.imageCache) ||
        stableStringify(
          readRawResultTranslations(entryMetadata, entry.resultID),
        ) !== stableStringify(entry.translations)
      ) {
        throw new Error("Result recycle entry metadata is invalid");
      }
      const validatedManifest = decodeFigureResultManifest(
        JSON.stringify({
          attachmentKey,
          imageCache:
            entry.imageCache === undefined
              ? {}
              : { [entry.resultID]: entry.imageCache },
          libraryID,
          results: [entry.record],
          schemaVersion: 7,
          translations:
            entry.translations === undefined
              ? {}
              : { [entry.resultID]: entry.translations },
          updatedAt: value.createdAt,
        }),
        { attachmentKey, libraryID: libraryID as number },
      );
      if (
        validatedManifest.results.length !== 1 ||
        stableStringify(validatedManifest.results[0]) !==
          stableStringify(entry.record)
      ) {
        throw new Error("Result recycle record is invalid");
      }
      const hasFormulaCase = entry.formulaCase !== undefined;
      const hasFormulaCaseFile = entry.formulaCaseFile !== undefined;
      if (hasFormulaCase !== hasFormulaCaseFile) {
        throw new Error("Result recycle formula case payload is incomplete");
      }
      if (hasFormulaCase) {
        if (entry.record.kind !== "formula") {
          throw new Error("Only formula results may contain formula cases");
        }
        const formulaCase = decodeFormulaCase(
          JSON.stringify(entry.formulaCase),
          entry.resultID,
        );
        if (entry.approvedFormula !== isFormulaCaseHumanApproved(formulaCase)) {
          throw new Error("Result recycle approval metadata is inconsistent");
        }
      } else if (entry.approvedFormula) {
        throw new Error("A result without a formula case cannot be approved");
      }
      ids.add(entry.resultID);
      resultCount++;
    }
  }
  if (resultCount > FIGURE_RESULT_RECYCLE_RESULT_LIMIT) {
    throw new Error("Result recycle operation exceeds the result limit");
  }
}

async function validateRecycleOperationV2StateTokens(
  operation: RecycleOperationManifestV2,
): Promise<void> {
  for (const entry of operation.groups.flatMap(({ entries }) => entries)) {
    if ((await computeResultRecycleStateToken(entry)) !== entry.stateToken) {
      throw new Error("Result recycle entry state token is invalid");
    }
  }
}

async function computeResultRecycleStateToken(
  entry: Pick<
    RecycleResultEntryV2,
    | "attachmentKey"
    | "documentItemKey"
    | "formulaCase"
    | "formulaCaseFile"
    | "imageCache"
    | "libraryID"
    | "record"
    | "translations"
  > & { image: Pick<RecycleResultEntryV2["image"], "sha256"> },
): Promise<string> {
  return sha256Text(
    stableStringify({
      attachmentKey: entry.attachmentKey,
      documentItemKey: entry.documentItemKey,
      formulaCase: entry.formulaCase,
      formulaCaseSha256: entry.formulaCaseFile?.sha256,
      imageCache: entry.imageCache,
      imageSha256: entry.image.sha256,
      libraryID: entry.libraryID,
      record: entry.record,
      translations: entry.translations,
    }),
  );
}

function validateV2File(
  file: Record<string, unknown>,
  libraryID: number,
  attachmentKey: string,
  resultID: string,
  kind: "formula-case" | "image",
): void {
  if (
    typeof file.relativePath !== "string" ||
    typeof file.payloadRelativePath !== "string" ||
    !isNonNegativeInteger(file.size) ||
    !isSha256(file.sha256)
  ) {
    throw new Error("Result recycle file metadata is invalid");
  }
  validateResultRelativePath(file.relativePath);
  validateV2PayloadRelativePath(file.payloadRelativePath);
  const expectedSource =
    kind === "image"
      ? `results/${libraryID}/${attachmentKey}/images/${resultID}.png`
      : `results/${libraryID}/${attachmentKey}/formula-cases/${resultID}.json`;
  const expectedPayload =
    kind === "image"
      ? `groups/${libraryID}/${attachmentKey}/${resultID}/image.png`
      : `groups/${libraryID}/${attachmentKey}/${resultID}/formula-case.json`;
  if (
    file.relativePath !== expectedSource ||
    file.payloadRelativePath !== expectedPayload
  ) {
    throw new Error("Result recycle file path does not match its owner");
  }
}

function validateV2PayloadRelativePath(relativePath: string): void {
  if (
    !/^groups\/\d+\/[A-Za-z0-9_-]+\/[a-z0-9][a-z0-9-]{0,127}\/(?:image\.png|formula-case\.json)$/.test(
      relativePath,
    ) ||
    relativePath.includes("..") ||
    relativePath.includes("\\")
  ) {
    throw new Error("Result recycle payload path is unsafe");
  }
}

function isSha256(value: unknown): value is string {
  return typeof value === "string" && /^[a-f0-9]{64}$/.test(value);
}

function isRecycleEntryKind(value: string): value is RecycleEntryKind {
  return (
    value === "attachment" ||
    value === "orphaned-attachment" ||
    value === "stale-temporary" ||
    value === "unreferenced-formula-case" ||
    value === "unreferenced-image"
  );
}

function deduplicateResultTargets<T extends ResultRecycleTarget>(
  targets: readonly T[],
): T[] {
  const unique = new Map<string, T>();
  for (const target of targets) {
    assertFigureResultAttachmentIdentity(
      target.libraryID,
      target.attachmentKey,
    );
    if (!RESULT_ID_PATTERN.test(target.resultID)) {
      throw new Error(`Figure result ID is invalid: ${target.resultID}`);
    }
    unique.set(
      `${target.libraryID}/${target.attachmentKey}/${target.resultID}`,
      target,
    );
  }
  return [...unique.values()];
}

function groupResultTargets<T extends ResultRecycleTarget>(
  targets: readonly T[],
): T[][] {
  const groups = new Map<string, T[]>();
  for (const target of deduplicateResultTargets(targets)) {
    const key = `${target.libraryID}/${target.attachmentKey}`;
    const group = groups.get(key) ?? [];
    group.push(target);
    groups.set(key, group);
  }
  return [...groups.values()];
}

function createManifestWithoutResults(
  manifest: FigureResultManifest,
  source: string,
  removedIDs: ReadonlySet<string>,
  updatedAt: string,
): FigureResultManifest {
  const results = manifest.results.filter(({ id }) => !removedIDs.has(id));
  const { imageCache, translations } = mergeRawManifestMetadata(
    manifest,
    source,
  );
  for (const resultID of removedIDs) {
    delete imageCache[resultID];
    delete translations[resultID];
  }
  return {
    ...manifest,
    imageCache,
    results,
    translations,
    updatedAt,
  };
}

function addEntriesToManifest(
  manifest: FigureResultManifest,
  source: string,
  entries: readonly RecycleResultEntryV2[],
  updatedAt: string,
): FigureResultManifest {
  const results = [...manifest.results, ...entries.map(({ record }) => record)];
  const { imageCache, translations } = mergeRawManifestMetadata(
    manifest,
    source,
  );
  for (const entry of entries) {
    if (entry.imageCache) {
      imageCache[entry.resultID] = entry.imageCache;
    } else {
      delete imageCache[entry.resultID];
    }
    if (entry.translations) {
      translations[entry.resultID] = entry.translations;
    } else {
      delete translations[entry.resultID];
    }
  }
  return {
    ...manifest,
    imageCache,
    results,
    translations,
    updatedAt,
  };
}

function mergeRawManifestMetadata(
  manifest: FigureResultManifest,
  source: string,
): Pick<FigureResultManifest, "imageCache" | "translations"> {
  const rawMetadata = parseRawManifestMetadata(source);
  return {
    imageCache: {
      ...(rawMetadata.imageCache as FigureResultManifest["imageCache"]),
      ...manifest.imageCache,
    },
    translations: {
      ...(rawMetadata.translations as FigureResultManifest["translations"]),
      ...manifest.translations,
    },
  };
}

interface RawResultManifestMetadata {
  imageCache: Record<string, unknown>;
  translations: Record<string, unknown>;
}

function parseRawManifestMetadata(source: string): RawResultManifestMetadata {
  const parsed = JSON.parse(source) as unknown;
  if (
    !isObjectRecord(parsed) ||
    !isObjectRecord(parsed.imageCache) ||
    !isObjectRecord(parsed.translations)
  ) {
    throw new Error("Result manifest metadata maps are invalid");
  }
  return {
    imageCache: parsed.imageCache,
    translations: parsed.translations,
  };
}

function readRawResultImageCache(
  metadata: RawResultManifestMetadata,
  resultID: string,
): RecycleResultEntryV2["imageCache"] {
  if (!Object.prototype.hasOwnProperty.call(metadata.imageCache, resultID)) {
    return undefined;
  }
  const value = metadata.imageCache[resultID];
  if (
    !isObjectRecord(value) ||
    !Number.isInteger(value.analysisVersion) ||
    (value.analysisVersion as number) <= 0 ||
    !isSha256(value.modelHash) ||
    typeof value.previewVersion !== "string" ||
    value.previewVersion.length === 0 ||
    value.previewVersion.length > 100 ||
    typeof value.fingerprint !== "string" ||
    typeof value.sourceFingerprint !== "string" ||
    !hasOnlyKeys(value, [
      "analysisVersion",
      "fingerprint",
      "modelHash",
      "previewVersion",
      "sourceFingerprint",
    ])
  ) {
    throw new Error(
      "Result manifest contains invalid raw image cache metadata",
    );
  }
  return {
    analysisVersion: value.analysisVersion as number,
    fingerprint: value.fingerprint,
    modelHash: value.modelHash,
    previewVersion: value.previewVersion,
    sourceFingerprint: value.sourceFingerprint,
  };
}

function readRawResultTranslations(
  metadata: RawResultManifestMetadata,
  resultID: string,
): RecycleResultEntryV2["translations"] {
  if (!Object.prototype.hasOwnProperty.call(metadata.translations, resultID)) {
    return undefined;
  }
  const value = metadata.translations[resultID];
  if (!isObjectRecord(value)) {
    throw new Error("Result manifest contains invalid raw translations");
  }
  const translations: NonNullable<RecycleResultEntryV2["translations"]> = {};
  for (const [contextKey, candidate] of Object.entries(value)) {
    if (
      !contextKey.startsWith("zotero-pdf-translate/v1:") ||
      contextKey.length > 160 ||
      !/^[A-Za-z0-9._:/%-]+$/.test(contextKey) ||
      !isObjectRecord(candidate) ||
      typeof candidate.source !== "string" ||
      typeof candidate.text !== "string" ||
      candidate.text.trim().length === 0 ||
      typeof candidate.translatedAt !== "string" ||
      candidate.translatedAt.length === 0 ||
      !hasOnlyKeys(candidate, ["source", "text", "translatedAt"])
    ) {
      throw new Error("Result manifest contains invalid raw translations");
    }
    translations[contextKey] = {
      source: candidate.source,
      text: candidate.text,
      translatedAt: candidate.translatedAt,
    };
  }
  return translations;
}

function hasOnlyKeys(
  value: Record<string, unknown>,
  allowed: readonly string[],
): boolean {
  const allowedKeys = new Set(allowed);
  return Object.keys(value).every((key) => allowedKeys.has(key));
}

function assertPreparedResultGroupMatches(
  expected: PreparedResultGroup,
  current: PreparedResultGroup,
): void {
  if (
    expected.beforeManifestSha256 !== current.beforeManifestSha256 ||
    expected.documentItemKey !== current.documentItemKey ||
    expected.entries.length !== current.entries.length ||
    expected.entries.some(
      (entry, index) => entry.stateToken !== current.entries[index]?.stateToken,
    )
  ) {
    throw new AttachmentStateChangedError();
  }
}

function sameAttachment(
  group: Pick<RecycleAttachmentGroupV2, "attachmentKey" | "libraryID">,
  target: AttachmentMaintenanceTarget,
): boolean {
  return (
    group.libraryID === target.libraryID &&
    group.attachmentKey === target.attachmentKey
  );
}

function replaceV2Group(
  operation: RecycleOperationManifestV2,
  replacement: RecycleAttachmentGroupV2,
): RecycleOperationManifestV2 {
  return {
    ...operation,
    groups: operation.groups.map((group) =>
      sameAttachment(group, replacement) ? replacement : group,
    ),
  };
}

function removeV2Group(
  operation: RecycleOperationManifestV2,
  removed: RecycleAttachmentGroupV2,
): RecycleOperationManifestV2 {
  return {
    ...operation,
    groups: operation.groups.filter((group) => !sameAttachment(group, removed)),
  };
}

function resultCommitFailure(
  error: unknown,
  target: AttachmentMaintenanceTarget,
  resultIDs: string[],
): ResultRecycleCommitFailure {
  const failure = maintenanceFailure(
    error,
    `${target.libraryID}/${target.attachmentKey}`,
  );
  return {
    ...failure,
    attachmentKey: target.attachmentKey,
    libraryID: target.libraryID,
    resultIDs,
  };
}

function utf8Size(value: string): number {
  return new TextEncoder().encode(value).byteLength;
}

async function sha256Text(value: string): Promise<string> {
  return sha256Bytes(new TextEncoder().encode(value));
}

async function sha256Bytes(value: Uint8Array): Promise<string> {
  const cryptoObject = globalThis.crypto as Crypto | undefined;
  if (!cryptoObject?.subtle) throw new Error("SHA-256 is unavailable");
  const copy = Uint8Array.from(value);
  const digest = await cryptoObject.subtle.digest("SHA-256", copy.buffer);
  return [...new Uint8Array(digest)]
    .map((byte) => byte.toString(16).padStart(2, "0"))
    .join("");
}

function stableStringify(value: unknown): string {
  if (Array.isArray(value)) {
    return `[${value.map(stableStringify).join(",")}]`;
  }
  if (isObjectRecord(value)) {
    return `{${Object.keys(value)
      .sort()
      .filter((key) => value[key] !== undefined)
      .map((key) => `${JSON.stringify(key)}:${stableStringify(value[key])}`)
      .join(",")}}`;
  }
  return JSON.stringify(value) ?? "null";
}

function validateResultRelativePath(path: string): void {
  if (
    !path ||
    path.includes("\\") ||
    path.includes("\0") ||
    path.startsWith("/") ||
    /^[A-Za-z]:/.test(path)
  ) {
    throw new UnsafeStoragePathError("Storage relative path is unsafe");
  }
  const parts = path.split("/");
  if (
    parts.length < 3 ||
    parts[0] !== "results" ||
    parts.some((part) => !part || part === "." || part === "..") ||
    parseLibraryID(parts[1]) === undefined ||
    !isAttachmentKey(parts[2])
  ) {
    throw new UnsafeStoragePathError("Storage relative path is unsafe");
  }
}

function assertContainedPath(
  root: string,
  path: string,
  allowRoot = false,
): void {
  const normalizedRoot = canonicalPath(root);
  const normalizedPath = canonicalPath(path);
  if (
    (!allowRoot && normalizedPath === normalizedRoot) ||
    (normalizedPath !== normalizedRoot &&
      !normalizedPath.startsWith(`${normalizedRoot}/`))
  ) {
    throw new UnsafeStoragePathError("Storage path escapes Formula Forge data");
  }
}

function canonicalPath(path: string): string {
  const normalized = path
    .replace(/\\/g, "/")
    .replace(/\/{2,}/g, "/")
    .replace(/\/$/, "");
  const parts = normalized.split("/");
  if (parts.some((part) => part === "..")) {
    throw new UnsafeStoragePathError("Storage path contains traversal");
  }
  return /^[A-Za-z]:/.test(normalized) ? normalized.toLowerCase() : normalized;
}

function pathParent(path: string): string | null {
  if (typeof PathUtils.parent === "function") return PathUtils.parent(path);
  const normalized = path.replace(/[\\/]+$/, "");
  const index = Math.max(
    normalized.lastIndexOf("/"),
    normalized.lastIndexOf("\\"),
  );
  if (index <= 0) return null;
  return normalized.slice(0, index);
}

function relativeFromAttachment(
  relativePath: string,
  libraryID: number,
  attachmentKey: string,
): string {
  const prefix = `results/${libraryID}/${attachmentKey}/`;
  if (!relativePath.startsWith(prefix)) {
    throw new UnsafeStoragePathError(
      "Scanned file escaped its attachment directory",
    );
  }
  return relativePath.slice(prefix.length);
}

function fileFingerprint(
  file: Pick<ScannedFile, "lastModified" | "relativePath" | "size">,
): string {
  return `${file.relativePath}:${file.size}:${file.lastModified}`;
}

class AttachmentStateChangedError extends Error {
  constructor() {
    super("Attachment results changed after recycle confirmation");
    this.name = "AttachmentStateChangedError";
  }
}

function assertExpectedAttachmentState(
  target: AttachmentMaintenanceTarget,
  prepared: PreparedAttachmentQuarantine,
): void {
  if (
    target.expectedStateToken !== undefined &&
    target.expectedStateToken !== prepared.stateToken
  ) {
    throw new AttachmentStateChangedError();
  }
}

function assertAttachmentStateMatches(
  expected: PreparedAttachmentQuarantine,
  current: PreparedAttachmentQuarantine,
): void {
  if (expected.stateToken !== current.stateToken) {
    throw new AttachmentStateChangedError();
  }
}

function maintenanceFailure(error: unknown, id: string): MaintenanceFailure {
  const failure = toError(error);
  return {
    error: failure.message,
    id,
    ...(failure instanceof AttachmentStateChangedError
      ? { reason: "attachment-state-changed" as const }
      : {}),
  };
}

function assertEvidenceMatches(
  expected: RecycleOperationEntry,
  current: RecycleOperationEntry,
): void {
  if (
    expected.relativePath !== current.relativePath ||
    expected.bytes !== current.bytes ||
    expected.lastModified !== current.lastModified ||
    expected.statSize !== current.statSize ||
    expected.documentItemKey !== current.documentItemKey ||
    expected.approvedFormulaCount !== current.approvedFormulaCount
  ) {
    throw new Error("Attachment results changed after cleanup was prepared");
  }
}

function assertAttachmentInfoMatches(
  target: AttachmentMaintenanceTarget,
  info: FigureResultAttachmentInfo,
): void {
  if (
    info.libraryID !== target.libraryID ||
    info.attachmentKey !== target.attachmentKey ||
    !isAttachmentKey(info.documentItemKey)
  ) {
    throw new Error("Zotero attachment ownership changed");
  }
}

function aggregateLibraries(
  scans: readonly AttachmentScan[],
): StorageLibraryInventory[] {
  const libraries = new Map<number, Map<string, AttachmentScan[]>>();
  for (const scan of scans) {
    const documents = libraries.get(scan.libraryID) ?? new Map();
    libraries.set(scan.libraryID, documents);
    const attachments = documents.get(scan.documentItemKey) ?? [];
    documents.set(scan.documentItemKey, attachments);
    attachments.push(scan);
  }

  return [...libraries.entries()]
    .sort(([first], [second]) => first - second)
    .map(([libraryID, documents]) => {
      const documentInventories = [...documents.entries()]
        .sort(([first], [second]) => first.localeCompare(second))
        .map(([documentItemKey, attachmentScans]) => {
          const attachments = attachmentScans
            .map(({ inventory }) => inventory)
            .sort((first, second) =>
              first.attachmentKey.localeCompare(second.attachmentKey),
            );
          return {
            ...sumUsage(attachments),
            attachments,
            documentCount: 1,
            documentItemKey,
            documentTitle: attachmentScans[0].documentTitle,
          } satisfies StorageDocumentInventory;
        });
      return {
        ...sumUsage(documentInventories),
        documentCount: documentInventories.length,
        documents: documentInventories,
        libraryID,
      } satisfies StorageLibraryInventory;
    });
}

function aggregateUsage(
  libraries: readonly StorageLibraryInventory[],
): StorageUsageSummary {
  const summary = sumUsage(libraries);
  return {
    ...summary,
    documentCount: libraries.reduce(
      (sum, library) => sum + library.documentCount,
      0,
    ),
  };
}

function sumUsage(values: readonly StorageUsageSummary[]): StorageUsageSummary {
  return values.reduce<StorageUsageSummary>(
    (sum, value) => ({
      attachmentCount: sum.attachmentCount + value.attachmentCount,
      bytes: sum.bytes + value.bytes,
      documentCount: sum.documentCount + value.documentCount,
      formulaCaseCount: sum.formulaCaseCount + value.formulaCaseCount,
      pngBytes: sum.pngBytes + value.pngBytes,
      pngCount: sum.pngCount + value.pngCount,
      resultCount: sum.resultCount + value.resultCount,
    }),
    emptyUsage(),
  );
}

function emptyUsage(): StorageUsageSummary {
  return {
    attachmentCount: 0,
    bytes: 0,
    documentCount: 0,
    formulaCaseCount: 0,
    pngBytes: 0,
    pngCount: 0,
    resultCount: 0,
  };
}

function emptyCleanupReport(
  requested: number,
  failed: MaintenanceFailure[],
): CleanupReport {
  return {
    approvedFormulaCount: 0,
    bytes: 0,
    failed,
    purged: 0,
    quarantined: 0,
    requested,
    skipped: Math.max(0, requested - failed.length),
  };
}

function diagnostic(
  kind: StorageDiagnostic["kind"],
  relativePath: string,
  detail: string,
  libraryID?: number,
  attachmentKey?: string,
): StorageDiagnostic {
  return {
    ...(attachmentKey === undefined ? {} : { attachmentKey }),
    detail,
    kind,
    ...(libraryID === undefined ? {} : { libraryID }),
    relativePath,
  };
}

function compareCandidates(
  first: StorageMaintenanceCandidate,
  second: StorageMaintenanceCandidate,
): number {
  return first.relativePath.localeCompare(second.relativePath);
}

function compareDiagnostics(
  first: StorageDiagnostic,
  second: StorageDiagnostic,
): number {
  return (
    first.relativePath.localeCompare(second.relativePath) ||
    first.kind.localeCompare(second.kind)
  );
}

function removeOverlappingPlans(
  plans: readonly PlannedQuarantine[],
): PlannedQuarantine[] {
  return [...plans]
    .sort(
      (first, second) =>
        first.entry.relativePath.length - second.entry.relativePath.length,
    )
    .filter(
      (plan, index, sorted) =>
        !sorted
          .slice(0, index)
          .some(({ entry }) =>
            plan.entry.relativePath.startsWith(`${entry.relativePath}/`),
          ),
    );
}

function deduplicateTargets(
  targets: readonly FigureResultMaintenanceTarget[],
): FigureResultMaintenanceTarget[] {
  const unique = new Map<string, FigureResultMaintenanceTarget>();
  for (const target of targets) {
    const key =
      "attachmentKey" in target
        ? `a:${target.libraryID}:${target.attachmentKey}`
        : `d:${target.libraryID}:${target.documentItemKey}`;
    unique.set(key, target);
  }
  return [...unique.values()];
}

async function mapWithConcurrency<Input, Output>(
  values: readonly Input[],
  concurrency: number,
  worker: (value: Input) => Promise<Output>,
  signal?: AbortSignal,
): Promise<Output[]> {
  const results = new Array<Output>(values.length);
  let nextIndex = 0;
  const run = async (): Promise<void> => {
    while (nextIndex < values.length) {
      throwIfAborted(signal);
      const index = nextIndex++;
      results[index] = await worker(values[index]);
    }
  };
  await Promise.all(
    Array.from({ length: Math.min(concurrency, values.length) }, () => run()),
  );
  return results;
}

function parseLibraryID(value: string): number | undefined {
  if (!/^(?:0|[1-9]\d*)$/.test(value)) return undefined;
  const parsed = Number(value);
  return Number.isSafeInteger(parsed) ? parsed : undefined;
}

function isAttachmentKey(value: string): boolean {
  return /^[A-Za-z0-9_-]+$/.test(value);
}

function normalizeSize(value: number | undefined): number {
  return typeof value === "number" && Number.isFinite(value) && value >= 0
    ? value
    : 0;
}

function normalizeTime(value: number | undefined): number {
  return typeof value === "number" && Number.isFinite(value) && value >= 0
    ? value
    : 0;
}

function isFiniteNonNegative(value: unknown): value is number {
  return typeof value === "number" && Number.isFinite(value) && value >= 0;
}

function isNonNegativeInteger(value: unknown): value is number {
  return typeof value === "number" && Number.isInteger(value) && value >= 0;
}

function isObjectRecord(value: unknown): value is Record<string, unknown> {
  return typeof value === "object" && value !== null && !Array.isArray(value);
}

function createRecordID(prefix: string): string {
  return `${prefix}-${Date.now().toString(36)}-${Math.random()
    .toString(36)
    .slice(2, 12)}`;
}

function hashString(value: string): string {
  let hash = 2166136261;
  for (let index = 0; index < value.length; index++) {
    hash ^= value.charCodeAt(index);
    hash = Math.imul(hash, 16777619);
  }
  return (hash >>> 0).toString(36);
}

function isUnsupportedSchemaError(error: unknown): boolean {
  return (
    !(error instanceof FigureResultManifestParseError) &&
    !(error instanceof FormulaCaseParseError) &&
    /newer than supported|unsupported schema/i.test(toError(error).message)
  );
}

function isUnsafePathError(error: unknown): boolean {
  return error instanceof UnsafeStoragePathError;
}

function toError(value: unknown): Error {
  return value instanceof Error ? value : new Error(String(value));
}
