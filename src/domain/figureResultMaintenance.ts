import type { FormulaCase } from "./formulaCases";
import type { FigureResultRecord } from "./figureResults";

export const FIGURE_RESULT_RECYCLE_SCHEMA_VERSION = 1;
export const FIGURE_RESULT_RECYCLE_BATCH_SCHEMA_VERSION = 2;
export const FIGURE_RESULT_RECYCLE_RESULT_LIMIT = 1_000;

export type StorageMaintenanceCandidateKind =
  | "orphaned-attachment"
  | "stale-temporary"
  | "unreferenced-formula-case"
  | "unreferenced-image";

export type StorageDiagnosticKind =
  | "corrupt-manifest"
  | "inaccessible-path"
  | "missing-image"
  | "unsafe-path"
  | "unknown-file"
  | "unsupported-manifest"
  | "invalid-recycle-operation";

export interface StorageUsageSummary {
  attachmentCount: number;
  bytes: number;
  documentCount: number;
  formulaCaseCount: number;
  pngBytes: number;
  pngCount: number;
  resultCount: number;
}

export interface StorageAttachmentInventory extends StorageUsageSummary {
  attachmentKey: string;
  attachmentTitle: string;
  approvedFormulaCount: number;
}

export interface StorageDocumentInventory extends StorageUsageSummary {
  attachments: StorageAttachmentInventory[];
  documentItemKey: string;
  documentTitle: string;
}

export interface StorageLibraryInventory extends StorageUsageSummary {
  documents: StorageDocumentInventory[];
  libraryID: number;
}

export interface StorageMaintenanceCandidate {
  approvedFormulaCount: number;
  attachmentKey: string;
  bytes: number;
  id: string;
  kind: StorageMaintenanceCandidateKind;
  lastModified: number;
  libraryID: number;
  relativePath: string;
}

export interface StorageDiagnostic {
  attachmentKey?: string;
  detail: string;
  kind: StorageDiagnosticKind;
  libraryID?: number;
  relativePath: string;
}

export interface RecycleOperationInventory {
  approvedFormulaCount: number;
  attachmentCount: number;
  bytes: number;
  createdAt: string;
  expiresAt: string;
  kind: "legacy-maintenance" | "result-batch";
  operationID: string;
  recoverableEntryCount: number;
  resultCount: number;
}

export interface RecycleBinInventory {
  bytes: number;
  operationCount: number;
  operations: RecycleOperationInventory[];
}

export interface StorageInventory extends StorageUsageSummary {
  caseCount: number;
  candidates: StorageMaintenanceCandidate[];
  diagnostics: StorageDiagnostic[];
  libraries: StorageLibraryInventory[];
  libraryCount: number;
  recycleBin: RecycleBinInventory;
  recycleBytes: number;
  resultsBytes: number;
  scannedAt: string;
  scanToken: string;
  totalBytes: number;
}

export interface AttachmentMaintenanceTarget {
  attachmentKey: string;
  /** Non-persistent token used to reject a whole-attachment recycle race. */
  expectedStateToken?: string;
  libraryID: number;
}

export interface AttachmentRecyclePreview {
  approvedFormulaCount: number;
  bytes: number;
  resultCount: number;
  stateToken: string;
}

export interface AttachmentRecyclePlan {
  approvedFormulaCount: number;
  bytes: number;
  resultCount: number;
  targets: AttachmentMaintenanceTarget[];
}

export interface ResultRecycleTarget {
  attachmentKey: string;
  libraryID: number;
  resultID: string;
}

export interface PreparedResultRecycleTarget extends ResultRecycleTarget {
  stateToken: string;
}

export interface ResultRecyclePlan {
  approvedFormulaCount: number;
  bytes: number;
  expiresAt: string;
  resultCount: number;
  targets: PreparedResultRecycleTarget[];
}

export interface ResultRecycleCommitFailure extends MaintenanceFailure {
  attachmentKey: string;
  libraryID: number;
  resultIDs: string[];
}

export interface ResultRecycleCommitReport {
  failed: ResultRecycleCommitFailure[];
  movedResultIDs: string[];
  operationID?: string;
  warnings: MaintenanceFailure[];
}

export interface RecycleResultFileV2 {
  payloadRelativePath: string;
  relativePath: string;
  sha256: string;
  size: number;
}

export interface RecycleResultImageCacheEntryV2 {
  analysisVersion: number;
  fingerprint: string;
  modelHash: string;
  previewVersion: string;
  sourceFingerprint: string;
}

export interface RecycleResultTranslationV2 {
  source: string;
  text: string;
  translatedAt: string;
}

export interface RecycleResultEntryV2 {
  approvedFormula: boolean;
  attachmentKey: string;
  documentItemKey: string;
  formulaCase?: FormulaCase;
  formulaCaseFile?: RecycleResultFileV2;
  image: RecycleResultFileV2;
  imageCache?: RecycleResultImageCacheEntryV2;
  libraryID: number;
  record: FigureResultRecord;
  resultID: string;
  stateToken: string;
  translations?: Record<string, RecycleResultTranslationV2>;
}

export interface RecycleAttachmentGroupV2 {
  attachmentKey: string;
  documentItemKey: string;
  entries: RecycleResultEntryV2[];
  libraryID: number;
  state: "prepared" | "quarantined" | "restoring";
  transition?: {
    afterManifestSha256: string;
    beforeManifestSha256: string;
    kind: "quarantine" | "restore";
  };
}

export interface RecycleOperationManifestV2 {
  createdAt: string;
  expiresAt: string;
  groups: RecycleAttachmentGroupV2[];
  operationID: string;
  operationKind: "result-batch";
  schemaVersion: 2;
}

export interface RecycleOperationEntryV1 {
  approvedFormulaCount: number;
  attachmentKey: string;
  bytes: number;
  documentItemKey?: string;
  kind: StorageMaintenanceCandidateKind | "attachment";
  lastModified: number;
  libraryID: number;
  relativePath: string;
  sourceID: string;
  statSize: number;
}

export interface RecycleOperationManifestV1 {
  createdAt: string;
  entries: RecycleOperationEntryV1[];
  expiresAt: string;
  operationID: string;
  schemaVersion: 1;
}

export type RecycleOperationManifest =
  | RecycleOperationManifestV1
  | RecycleOperationManifestV2;

export interface DocumentMaintenanceTarget {
  documentItemKey: string;
  libraryID: number;
}

export type FigureResultMaintenanceTarget =
  | AttachmentMaintenanceTarget
  | DocumentMaintenanceTarget;

export interface MaintenanceFailure {
  error: string;
  id: string;
  reason?: "attachment-state-changed";
}

export interface CleanupReport {
  approvedFormulaCount: number;
  bytes: number;
  failed: MaintenanceFailure[];
  operationID?: string;
  purged: number;
  quarantined: number;
  requested: number;
  skipped: number;
}

export interface RestoreConflict {
  relativePath: string;
  reason: "destination-exists" | "unsafe-path";
}

export interface RestoreReport {
  bytes: number;
  complete: boolean;
  conflicts: RestoreConflict[];
  failed: MaintenanceFailure[];
  operationID: string;
  restored: number;
}
