import type { FormulaCandidateSource, FormulaCaseStatus } from "./formulaCases";
import type { Rect } from "./layout";

export const FORMULA_REVIEW_QUEUE_STATUSES = [
  "unrecognized",
  "provisional",
  "needs-human",
  "approved",
  "rejected",
  "stale",
] as const satisfies readonly FormulaCaseStatus[];

export type FormulaReviewQueueStatus =
  (typeof FORMULA_REVIEW_QUEUE_STATUSES)[number];
export type FormulaReviewQueueFilter =
  | "all"
  | "pending"
  | FormulaReviewQueueStatus;

export const FORMULA_REVIEW_ALL_DOCUMENTS = "all";

export interface FormulaReviewCandidateView {
  adapterId?: string;
  createdAt: string;
  id: string;
  latex: string;
  model?: string;
  source: FormulaCandidateSource;
  supersedesCandidateID?: string;
}

export interface FormulaReviewRecordView {
  adapterId?: string;
  candidateID: string;
  createdAt: string;
  decision: "accept" | "reject" | "abstain" | "revise";
  id: string;
  kind: "deterministic" | "model" | "human";
  model?: string;
  reason?: string;
  revisionCandidateID?: string;
}

export interface FormulaReviewQueueEntry {
  attachmentKey: string;
  attachmentTitle: string;
  candidates: readonly FormulaReviewCandidateView[];
  comment: string;
  documentCreators?: readonly string[];
  documentItemKey: string;
  documentTitle: string;
  documentYear?: string;
  id: string;
  imageIdentity: string;
  libraryID: number;
  libraryName: string;
  pageIndex: number;
  pageLabel: string;
  paperReference?: string;
  rect: Rect;
  resultID: string;
  revision: number;
  reviews: readonly FormulaReviewRecordView[];
  selectedCandidateID?: string;
  /** Monotonic in-memory ordering token. It is never persisted to result data. */
  sourceGeneration: number;
  status: FormulaReviewQueueStatus;
  updatedAt: string;
}

export interface FormulaReviewTombstone {
  entryID: string;
  generation: number;
}

export type FormulaReviewUpdateEvent =
  | {
      entry: FormulaReviewQueueEntry;
      entryID: string;
      generation: number;
      kind: "upsert";
    }
  | {
      entryID: string;
      generation: number;
      kind: "delete";
    };

export interface FormulaReviewSnapshot {
  entries: readonly FormulaReviewQueueEntry[];
  loadedAt: string;
  snapshotGeneration: number;
  tombstones: readonly FormulaReviewTombstone[];
}

export interface FormulaReviewPageGroup {
  entries: readonly FormulaReviewQueueEntry[];
  pageIndex: number;
  pageLabel: string;
}

export interface FormulaReviewAttachmentGroup {
  attachmentKey: string;
  attachmentTitle: string;
  pages: readonly FormulaReviewPageGroup[];
}

export interface FormulaReviewDocumentGroup {
  attachments: readonly FormulaReviewAttachmentGroup[];
  documentItemKey: string;
  documentTitle: string;
  libraryID: number;
  libraryName: string;
}

export interface FormulaReviewImage {
  dataURL: string;
}

export interface SaveAndApproveFormulaReviewRequest {
  candidateID: string;
  entryID: string;
  expectedImageIdentity: string;
  expectedRevision: number;
  latex: string;
}

export interface SaveFormulaReviewDraftRequest {
  candidateID: string;
  entryID: string;
  expectedImageIdentity: string;
  expectedRevision: number;
  latex: string;
}

export interface RejectFormulaReviewRequest {
  candidateID: string;
  entryID: string;
  expectedImageIdentity: string;
  expectedRevision: number;
  reason?: string;
}

export interface RequestFormulaRecognition {
  entryID: string;
  expectedImageIdentity: string;
  expectedRevision: number;
  /** Explicitly separates an intentional re-recognition from normal deduping. */
  operationNonce?: string;
  profileID?: string;
}

export interface RequestFormulaModelReview extends RequestFormulaRecognition {
  candidateID: string;
}

export function filterFormulaReviewQueue(
  entries: readonly FormulaReviewQueueEntry[],
  filter: FormulaReviewQueueFilter,
): FormulaReviewQueueEntry[] {
  if (filter === "all") return [...entries];
  if (filter === "pending") {
    return entries.filter(
      ({ status }) =>
        status === "unrecognized" ||
        status === "provisional" ||
        status === "needs-human",
    );
  }
  return entries.filter(({ status }) => status === filter);
}

export function getFormulaReviewDocumentKey(
  entry: Pick<FormulaReviewQueueEntry, "documentItemKey" | "libraryID">,
): string {
  return `${entry.libraryID}:${entry.documentItemKey}`;
}

export function getFormulaReviewAttachmentKey(
  entry: Pick<FormulaReviewQueueEntry, "attachmentKey" | "libraryID">,
): string {
  return `${entry.libraryID}:${entry.attachmentKey}`;
}

export function getFormulaReviewPageKey(
  entry: Pick<
    FormulaReviewQueueEntry,
    "attachmentKey" | "libraryID" | "pageIndex"
  >,
): string {
  return `${getFormulaReviewAttachmentKey(entry)}:${entry.pageIndex}`;
}

export function filterFormulaReviewQueueByDocument(
  entries: readonly FormulaReviewQueueEntry[],
  documentKey: string,
): FormulaReviewQueueEntry[] {
  if (documentKey === FORMULA_REVIEW_ALL_DOCUMENTS) return [...entries];
  return entries.filter(
    (entry) => getFormulaReviewDocumentKey(entry) === documentKey,
  );
}

export function shouldShowFormulaReviewLibraryName(
  entries: readonly Pick<FormulaReviewQueueEntry, "libraryID">[],
): boolean {
  const libraryIDs = new Set<number>();
  for (const { libraryID } of entries) {
    libraryIDs.add(libraryID);
    if (libraryIDs.size > 1) return true;
  }
  return false;
}

export function searchFormulaReviewQueue(
  entries: readonly FormulaReviewQueueEntry[],
  query: string,
  ordinalEntries: readonly FormulaReviewQueueEntry[] = entries,
  documentOrdinals?: ReadonlyMap<string, number>,
): FormulaReviewQueueEntry[] {
  const terms = normalizeSearchText(query).split(" ").filter(Boolean);
  if (!terms.length) return [...entries];
  const ordinals =
    documentOrdinals ?? buildFormulaReviewDocumentOrdinals(ordinalEntries);
  return entries.filter((entry) => {
    const ordinal = ordinals.get(entry.id) ?? 1;
    const searchable = normalizeSearchText(
      [
        entry.documentTitle,
        entry.attachmentTitle,
        ...(entry.documentCreators ?? []),
        entry.documentYear ?? "",
        entry.libraryName,
        entry.pageLabel,
        entry.paperReference ?? "",
        entry.comment,
        `review ${ordinal}`,
        `#${ordinal}`,
        ...entry.candidates.map(({ latex }) => latex),
        ...entry.reviews.flatMap(({ model, reason }) => [
          model ?? "",
          reason ?? "",
        ]),
      ].join(" "),
    );
    return terms.every((term) => searchable.includes(term));
  });
}

export function groupFormulaReviewQueue(
  entries: readonly FormulaReviewQueueEntry[],
): FormulaReviewDocumentGroup[] {
  type MutableAttachmentGroup = Omit<FormulaReviewAttachmentGroup, "pages"> & {
    pages: FormulaReviewPageGroup[];
    pagesByIndex: Map<number, FormulaReviewPageGroup>;
  };
  type MutableDocumentGroup = Omit<
    FormulaReviewDocumentGroup,
    "attachments"
  > & {
    attachments: MutableAttachmentGroup[];
    attachmentsByKey: Map<string, MutableAttachmentGroup>;
  };
  const documents = new Map<string, MutableDocumentGroup>();
  for (const entry of entries) {
    const documentKey = getFormulaReviewDocumentKey(entry);
    let documentGroup = documents.get(documentKey);
    if (!documentGroup) {
      documentGroup = {
        attachments: [],
        attachmentsByKey: new Map(),
        documentItemKey: entry.documentItemKey,
        documentTitle: entry.documentTitle,
        libraryID: entry.libraryID,
        libraryName: entry.libraryName,
      };
      documents.set(documentKey, documentGroup);
    }
    let attachmentGroup = documentGroup.attachmentsByKey.get(
      entry.attachmentKey,
    );
    if (!attachmentGroup) {
      attachmentGroup = {
        attachmentKey: entry.attachmentKey,
        attachmentTitle: entry.attachmentTitle,
        pages: [],
        pagesByIndex: new Map(),
      };
      documentGroup.attachments.push(attachmentGroup);
      documentGroup.attachmentsByKey.set(entry.attachmentKey, attachmentGroup);
    }
    let pageGroup = attachmentGroup.pagesByIndex.get(entry.pageIndex);
    if (!pageGroup) {
      pageGroup = {
        entries: [],
        pageIndex: entry.pageIndex,
        pageLabel: entry.pageLabel,
      };
      attachmentGroup.pages.push(pageGroup);
      attachmentGroup.pagesByIndex.set(entry.pageIndex, pageGroup);
    }
    (pageGroup.entries as FormulaReviewQueueEntry[]).push(entry);
  }
  return [...documents.values()].map((documentGroup) => ({
    attachments: documentGroup.attachments.map((attachmentGroup) => ({
      attachmentKey: attachmentGroup.attachmentKey,
      attachmentTitle: attachmentGroup.attachmentTitle,
      pages: attachmentGroup.pages,
    })),
    documentItemKey: documentGroup.documentItemKey,
    documentTitle: documentGroup.documentTitle,
    libraryID: documentGroup.libraryID,
    libraryName: documentGroup.libraryName,
  }));
}

export function getFormulaReviewPageOrdinal(
  entries: readonly FormulaReviewQueueEntry[],
  entry: FormulaReviewQueueEntry,
): number {
  const pageEntries = entries.filter(
    (candidate) =>
      candidate.libraryID === entry.libraryID &&
      candidate.attachmentKey === entry.attachmentKey &&
      candidate.pageIndex === entry.pageIndex,
  );
  const index = pageEntries.findIndex(({ id }) => id === entry.id);
  return index < 0 ? 1 : index + 1;
}

export function getFormulaReviewDocumentOrdinal(
  entries: readonly FormulaReviewQueueEntry[],
  entry: FormulaReviewQueueEntry,
): number {
  return buildFormulaReviewDocumentOrdinals(entries).get(entry.id) ?? 1;
}

export function buildFormulaReviewDocumentOrdinals(
  entries: readonly FormulaReviewQueueEntry[],
): ReadonlyMap<string, number> {
  const attachments = new Map<string, FormulaReviewQueueEntry[]>();
  for (const entry of entries) {
    const attachmentKey = getFormulaReviewAttachmentKey(entry);
    const attachmentEntries = attachments.get(attachmentKey);
    if (attachmentEntries) attachmentEntries.push(entry);
    else attachments.set(attachmentKey, [entry]);
  }
  const ordinals = new Map<string, number>();
  for (const attachmentEntries of attachments.values()) {
    attachmentEntries.sort(compareFormulaReviewPdfEntries);
    for (const [index, entry] of attachmentEntries.entries()) {
      ordinals.set(entry.id, index + 1);
    }
  }
  return ordinals;
}

export function normalizeFormulaPaperReference(
  value: string,
): string | undefined {
  const normalized = value
    .trim()
    .replace(/^[.\u00b7\u2022]+\s*(?=\()/u, "")
    .trim();
  return normalized || undefined;
}

export function getAdjacentFormulaReviewEntryID(
  entries: readonly FormulaReviewQueueEntry[],
  currentEntryID: string | undefined,
  direction: -1 | 1,
): string | undefined {
  if (!entries.length) return undefined;
  const currentIndex = currentEntryID
    ? entries.findIndex(({ id }) => id === currentEntryID)
    : -1;
  if (currentIndex < 0) return entries[0].id;
  return entries[currentIndex + direction]?.id;
}

export function shouldWarnBeforeFormulaCopy(
  status: FormulaReviewQueueStatus,
): boolean {
  return status !== "approved";
}

export function shouldApplyFormulaReviewUpdate(
  current: FormulaReviewQueueEntry | undefined,
  tombstoneGeneration: number | undefined,
  update: FormulaReviewUpdateEvent,
): boolean {
  if (update.kind === "upsert" && update.entry.id !== update.entryID) {
    return false;
  }
  if (
    update.kind === "upsert" &&
    update.entry.sourceGeneration !== update.generation
  ) {
    return false;
  }
  if (tombstoneGeneration !== undefined) {
    if (update.generation < tombstoneGeneration) return false;
    if (update.generation === tombstoneGeneration) return false;
  }
  if (!current) return true;
  if (update.generation <= current.sourceGeneration) return false;
  return true;
}

export function isFormulaReviewEqualGenerationConflict(
  current: FormulaReviewQueueEntry | undefined,
  tombstoneGeneration: number | undefined,
  update: FormulaReviewUpdateEvent,
): boolean {
  if (tombstoneGeneration === update.generation) {
    return update.kind === "upsert";
  }
  if (!current || current.sourceGeneration !== update.generation) return false;
  if (update.kind === "delete") return true;
  return !(
    current.imageIdentity === update.entry.imageIdentity &&
    current.revision === update.entry.revision &&
    current.updatedAt === update.entry.updatedAt
  );
}

export function isFormulaReviewQueueStatus(
  value: FormulaCaseStatus,
): value is FormulaReviewQueueStatus {
  return (
    FORMULA_REVIEW_QUEUE_STATUSES as readonly FormulaCaseStatus[]
  ).includes(value);
}

function normalizeSearchText(value: string): string {
  return value.trim().replace(/\s+/g, " ").toLocaleLowerCase();
}

function compareFormulaReviewPdfEntries(
  first: FormulaReviewQueueEntry,
  second: FormulaReviewQueueEntry,
): number {
  return (
    first.pageIndex - second.pageIndex ||
    first.rect[1] - second.rect[1] ||
    first.rect[0] - second.rect[0] ||
    first.rect[3] - second.rect[3] ||
    first.rect[2] - second.rect[2] ||
    first.resultID.localeCompare(second.resultID)
  );
}
