export const FIGURE_RESULT_RECYCLE_SCHEMA_VERSION = 1;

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
  bytes: number;
  createdAt: string;
  expiresAt: string;
  operationID: string;
  recoverableEntryCount: number;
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
