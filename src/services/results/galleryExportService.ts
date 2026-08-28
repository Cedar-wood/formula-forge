import packageDetails = require("../../../package.json");
import {
  GALLERY_EXPORT_MAX_ENTRIES,
  GALLERY_EXPORT_MAX_SOURCE_BYTES,
  GALLERY_EXPORT_SCHEMA_VERSION,
  sanitizeGalleryExportFilenameSegment,
  type GalleryExportManifest,
  type GalleryExportManifestEntry,
  type GalleryExportReceipt,
  type GalleryLatexCopyResult,
} from "../../domain/galleryExport";
import { parseFormulaBatchEntryID } from "../../domain/formulaBatch";
import {
  getSelectedFormulaCandidate,
  isFormulaCaseHumanApproved,
  type FormulaCase,
  type FormulaCaseStatus,
} from "../../domain/formulaCases";
import type { FigureResultKind } from "../../domain/figureResults";
import { normalizeFormulaPaperReference } from "../../domain/formulaReview";
import type { Rect } from "../../domain/layout";
import {
  createZoteroGalleryExportPlatform,
  type GalleryExportPlatform,
} from "../../platform/zotero/galleryExport";
import { createStoredZip } from "../portable/storedZip";
import type {
  StoredFigureResult,
  StoredFormulaCaseResult,
} from "./figureResultStore";

export type GalleryExportLimitCode = "too-large" | "too-many-entries";

export class GalleryExportLimitError extends Error {
  constructor(
    public readonly code: GalleryExportLimitCode,
    message: string,
  ) {
    super(message);
    this.name = "GalleryExportLimitError";
  }
}

export class GalleryExportTargetChangedError extends Error {
  constructor() {
    super("A selected gallery result changed while it was being exported");
    this.name = "GalleryExportTargetChangedError";
  }
}

interface GalleryExportResultStore {
  list(item: Zotero.Item): Promise<StoredFigureResult[]>;
  listFormulaCases(item: Zotero.Item): Promise<StoredFormulaCaseResult[]>;
}

export interface GalleryExportServiceOptions {
  /** Tests may lower, but never raise, the public export limits. */
  limits?: {
    maxEntries?: number;
    maxSourceBytes?: number;
  };
  now?: () => Date;
  platform?: GalleryExportPlatform;
  pluginVersion?: string;
}

interface ResolvedGalleryExportTarget {
  attachmentKey: string;
  attachmentTitle: string;
  documentItemKey: string;
  documentTitle: string;
  entryID: string;
  formulaCase?: FormulaCase;
  formulaHumanApproved?: boolean;
  formulaStatus?: FormulaCaseStatus;
  imagePath: string;
  imageStat: GalleryExportImageStat;
  kind: FigureResultKind;
  latex?: string;
  libraryID: number;
  pageIndex: number;
  pageLabel: string;
  paperReference?: string;
  rect: Rect;
  resultID: string;
  resultSnapshot: string;
  tag: string;
}

interface GalleryExportImageStat {
  lastModified: number;
  size: number;
}

interface LoadedGalleryExportTarget {
  image: Uint8Array;
  target: ResolvedGalleryExportTarget;
}

interface ParsedGalleryExportTarget {
  attachmentKey: string;
  entryID: string;
  libraryID: number;
  resultID: string;
}

export class GalleryExportService {
  private readonly maxEntries: number;
  private readonly maxSourceBytes: number;
  private readonly now: () => Date;
  private readonly platform: GalleryExportPlatform;
  private readonly pluginVersion: string;

  constructor(
    private readonly resultStore: GalleryExportResultStore,
    options: GalleryExportServiceOptions = {},
  ) {
    this.platform = options.platform ?? createZoteroGalleryExportPlatform();
    this.pluginVersion = options.pluginVersion ?? packageDetails.version;
    this.now = options.now ?? (() => new Date());
    this.maxEntries = resolveLoweredLimit(
      options.limits?.maxEntries,
      GALLERY_EXPORT_MAX_ENTRIES,
    );
    this.maxSourceBytes = resolveLoweredLimit(
      options.limits?.maxSourceBytes,
      GALLERY_EXPORT_MAX_SOURCE_BYTES,
    );
  }

  public async copyImage(entryID: string): Promise<void> {
    const [resolved] = await this.resolveTargets([entryID]);
    const [loaded] = await this.readImagesAndRevalidate([resolved]);
    this.platform.copyPng(loaded.image);
  }

  public async saveImageAs(entryID: string): Promise<boolean> {
    const [resolved] = await this.resolveTargets([entryID]);
    const path = await this.platform.chooseSavePath({
      filterLabel: "PNG image (*.png)",
      filterPattern: "*.png",
      suggestedName: `${createResultFilenameBase(resolved)}.png`,
      title: "Save Formula Forge image",
    });
    if (!path) return false;
    const [loaded] = await this.readImagesAndRevalidate([resolved]);
    await this.platform.writeFileAtomically(path, loaded.image);
    return true;
  }

  public async copyLatex(entryID: string): Promise<GalleryLatexCopyResult> {
    const [resolved] = await this.resolveTargets([entryID]);
    if (resolved.kind !== "formula") {
      throw new Error("LaTeX is only available for formula results");
    }
    if (!resolved.latex) {
      throw new Error("Formula result has no current LaTeX candidate");
    }
    this.platform.copyText(resolved.latex);
    return {
      humanApproved: resolved.formulaHumanApproved === true,
      latex: resolved.latex,
    };
  }

  public async copySource(entryID: string): Promise<string> {
    const [resolved] = await this.resolveTargets([entryID]);
    const source = formatGalleryExportSource(resolved);
    this.platform.copyText(source);
    return source;
  }

  public async exportEntries(
    entryIDs: readonly string[],
  ): Promise<GalleryExportReceipt | undefined> {
    const uniqueEntryIDs = normalizeEntryIDs(entryIDs);
    this.assertEntryLimit(uniqueEntryIDs.length);
    const initiallyResolved = await this.resolveTargets(uniqueEntryIDs);
    const path = await this.platform.chooseSavePath({
      filterLabel: "ZIP archive (*.zip)",
      filterPattern: "*.zip",
      suggestedName: createArchiveFilename(this.now()),
      title: "Export Formula Forge results",
    });
    if (!path) return undefined;

    const loaded = await this.readImagesAndRevalidate(
      initiallyResolved,
      this.maxSourceBytes,
    );
    const createdAt = this.now().toISOString();
    const { archive, sourceBytes } = await this.createArchive(
      loaded,
      createdAt,
    );
    await this.platform.writeFileAtomically(path, archive);
    return {
      archiveBytes: archive.byteLength,
      entryCount: loaded.length,
      path,
      sourceBytes,
    };
  }

  private async createArchive(
    loadedTargets: readonly LoadedGalleryExportTarget[],
    createdAt: string,
  ): Promise<{ archive: Uint8Array; sourceBytes: number }> {
    const encoder = new TextEncoder();
    const usedPaths = new Set<string>();
    const files: Array<{ data: Uint8Array; path: string }> = [];
    const entries: GalleryExportManifestEntry[] = [];
    let sourceBytes = 0;
    const ordered = [...loadedTargets].sort(compareLoadedTargets);
    for (const { image, target } of ordered) {
      const directory = createTargetDirectory(target);
      const filenameBase = createResultFilenameBase(target);
      const imageFile = claimArchivePath(
        `${directory}/${filenameBase}.png`,
        usedPaths,
      );
      sourceBytes = this.addSourceBytes(sourceBytes, image.byteLength);
      files.push({ data: image, path: imageFile });
      const manifestEntry: GalleryExportManifestEntry = {
        attachmentKey: target.attachmentKey,
        attachmentTitle: target.attachmentTitle,
        documentItemKey: target.documentItemKey,
        documentTitle: target.documentTitle,
        ...(target.formulaHumanApproved === undefined
          ? {}
          : { formulaHumanApproved: target.formulaHumanApproved }),
        ...(target.formulaStatus === undefined
          ? {}
          : { formulaStatus: target.formulaStatus }),
        imageBytes: image.byteLength,
        imageFile,
        imageSha256: await sha256Hex(image),
        kind: target.kind,
        libraryID: target.libraryID,
        pageIndex: target.pageIndex,
        pageLabel: target.pageLabel,
        ...(target.paperReference === undefined
          ? {}
          : { paperReference: target.paperReference }),
        resultID: target.resultID,
      };
      if (
        target.kind === "formula" &&
        target.formulaHumanApproved === true &&
        target.latex
      ) {
        const latex = encoder.encode(target.latex);
        sourceBytes = this.addSourceBytes(sourceBytes, latex.byteLength);
        const latexFile = claimArchivePath(
          `${directory}/${filenameBase}.tex`,
          usedPaths,
        );
        files.push({ data: latex, path: latexFile });
        manifestEntry.latexBytes = latex.byteLength;
        manifestEntry.latexFile = latexFile;
        manifestEntry.latexSha256 = await sha256Hex(latex);
      }
      entries.push(manifestEntry);
    }
    const manifest: GalleryExportManifest = {
      createdAt,
      entries,
      pluginVersion: this.pluginVersion,
      schemaVersion: GALLERY_EXPORT_SCHEMA_VERSION,
    };
    files.unshift({
      data: encoder.encode(JSON.stringify(manifest, null, 2)),
      path: "manifest.json",
    });
    return { archive: createStoredZip(files), sourceBytes };
  }

  private async readImagesAndRevalidate(
    initiallyResolved: readonly ResolvedGalleryExportTarget[],
    maximumBytes = Number.POSITIVE_INFINITY,
  ): Promise<LoadedGalleryExportTarget[]> {
    const loaded: LoadedGalleryExportTarget[] = [];
    let bytesRead = 0;
    for (const target of initiallyResolved) {
      const beforeRead = await this.statImageForRevalidation(target.imagePath);
      this.assertImageStatMatches(target.imageStat, beforeRead);
      let image: Uint8Array;
      try {
        image = await this.platform.readFile(target.imagePath);
      } catch {
        throw new GalleryExportTargetChangedError();
      }
      const afterRead = await this.statImageForRevalidation(target.imagePath);
      this.assertImageStatMatches(target.imageStat, afterRead);
      if (image.byteLength !== target.imageStat.size) {
        throw new GalleryExportTargetChangedError();
      }
      if (!image.byteLength) {
        throw new Error(`Gallery result image is empty: ${target.resultID}`);
      }
      bytesRead += image.byteLength;
      if (bytesRead > maximumBytes) this.throwTooLarge();
      loaded.push({ image: copyBytes(image), target });
    }
    let current: ResolvedGalleryExportTarget[];
    try {
      current = await this.resolveTargets(
        initiallyResolved.map(({ entryID }) => entryID),
      );
    } catch {
      throw new GalleryExportTargetChangedError();
    }
    const currentByID = new Map(
      current.map((target) => [target.entryID, target]),
    );
    for (const original of initiallyResolved) {
      const replacement = currentByID.get(original.entryID);
      if (
        !replacement ||
        original.resultSnapshot !== replacement.resultSnapshot
      ) {
        throw new GalleryExportTargetChangedError();
      }
    }
    return loaded;
  }

  private async statImageForRevalidation(
    path: string,
  ): Promise<GalleryExportImageStat> {
    try {
      return normalizeImageStat(await this.platform.statFile(path));
    } catch (error) {
      if (error instanceof GalleryExportTargetChangedError) throw error;
      throw new GalleryExportTargetChangedError();
    }
  }

  private assertImageStatMatches(
    expected: GalleryExportImageStat,
    current: GalleryExportImageStat,
  ): void {
    if (
      expected.size !== current.size ||
      expected.lastModified !== current.lastModified
    ) {
      throw new GalleryExportTargetChangedError();
    }
  }

  private async resolveTargets(
    entryIDs: readonly string[],
  ): Promise<ResolvedGalleryExportTarget[]> {
    const parsed = normalizeEntryIDs(entryIDs).map(parseEntryID);
    if (!parsed.length) throw new Error("No gallery results were selected");
    const groups = new Map<string, ParsedGalleryExportTarget[]>();
    for (const target of parsed) {
      const key = `${target.libraryID}:${target.attachmentKey}`;
      const group = groups.get(key);
      if (group) group.push(target);
      else groups.set(key, [target]);
    }
    const resolvedByID = new Map<string, ResolvedGalleryExportTarget>();
    for (const targets of groups.values()) {
      const resolved = await this.resolveAttachmentTargets(targets);
      for (const target of resolved) resolvedByID.set(target.entryID, target);
    }
    return parsed.map((target) => {
      const resolved = resolvedByID.get(target.entryID);
      if (!resolved) {
        throw new Error(
          `Gallery result is no longer available: ${target.entryID}`,
        );
      }
      return resolved;
    });
  }

  private async resolveAttachmentTargets(
    targets: readonly ParsedGalleryExportTarget[],
  ): Promise<ResolvedGalleryExportTarget[]> {
    const first = targets[0];
    const attachment = await this.platform.getAttachment(
      first.libraryID,
      first.attachmentKey,
    );
    if (
      !attachment ||
      !attachment.isPDFAttachment() ||
      attachment.libraryID !== first.libraryID ||
      attachment.key !== first.attachmentKey
    ) {
      throw new Error(
        `Gallery PDF attachment is no longer available: ${first.attachmentKey}`,
      );
    }
    const results = await this.resultStore.list(attachment);
    const resultsByID = new Map(results.map((result) => [result.id, result]));
    const selectedResults = targets.map((target) => {
      const result = resultsByID.get(target.resultID);
      if (!result) {
        throw new Error(
          `Gallery result is no longer available: ${target.entryID}`,
        );
      }
      return result;
    });
    const formulaCases = selectedResults.some(({ kind }) => kind === "formula")
      ? await this.resultStore.listFormulaCases(attachment)
      : [];
    const casesByID = new Map(
      formulaCases.map(({ formulaCase }) => [
        formulaCase.resultId,
        formulaCase,
      ]),
    );
    const documentItem = attachment.topLevelItem ?? attachment;
    const attachmentTitle =
      attachment.getDisplayTitle().trim() || "Untitled PDF";
    const documentTitle =
      documentItem.getDisplayTitle().trim() || attachmentTitle;
    return Promise.all(
      targets.map(async (target, index) => {
        const result = selectedResults[index];
        const formulaCase = casesByID.get(result.id);
        const selectedCandidate = formulaCase
          ? getSelectedFormulaCandidate(formulaCase)
          : undefined;
        const humanApproved = formulaCase
          ? isFormulaCaseHumanApproved(formulaCase)
          : false;
        const latex = humanApproved
          ? selectedCandidate?.latex
          : result.latex?.trim() || undefined;
        const formulaStatus =
          result.kind === "formula"
            ? (formulaCase?.status ?? (latex ? "provisional" : "unrecognized"))
            : undefined;
        const paperReference = normalizeFormulaPaperReference(
          result.detectedComment ?? result.comment,
        );
        const imageStat = normalizeImageStat(
          await this.platform.statFile(result.imagePath),
        );
        const resolved: Omit<ResolvedGalleryExportTarget, "resultSnapshot"> = {
          attachmentKey: attachment.key,
          attachmentTitle,
          documentItemKey: documentItem.key,
          documentTitle,
          entryID: target.entryID,
          ...(formulaCase === undefined ? {} : { formulaCase }),
          ...(result.kind === "formula"
            ? { formulaHumanApproved: humanApproved, formulaStatus }
            : {}),
          imagePath: result.imagePath,
          imageStat,
          kind: result.kind,
          ...(latex === undefined ? {} : { latex }),
          libraryID: attachment.libraryID,
          pageIndex: result.pageIndex,
          pageLabel: result.pageLabel || String(result.pageIndex + 1),
          ...(paperReference === undefined ? {} : { paperReference }),
          rect: [...result.rect] as Rect,
          resultID: result.id,
          tag: result.tag,
        };
        return {
          ...resolved,
          resultSnapshot: createResultSnapshot(resolved, result),
        };
      }),
    );
  }

  private assertEntryLimit(count: number): void {
    if (!count) throw new Error("No gallery results were selected");
    if (count > this.maxEntries) {
      throw new GalleryExportLimitError(
        "too-many-entries",
        `Select at most ${this.maxEntries} gallery results for one ZIP export`,
      );
    }
  }

  private addSourceBytes(current: number, additional: number): number {
    const next = current + additional;
    if (!Number.isSafeInteger(next) || next > this.maxSourceBytes) {
      this.throwTooLarge();
    }
    return next;
  }

  private throwTooLarge(): never {
    throw new GalleryExportLimitError(
      "too-large",
      `Selected gallery files exceed ${this.maxSourceBytes} bytes`,
    );
  }
}

function normalizeEntryIDs(entryIDs: readonly string[]): string[] {
  const normalized: string[] = [];
  const seen = new Set<string>();
  for (const entryID of entryIDs) {
    if (typeof entryID !== "string" || !entryID) {
      throw new Error("Gallery result ID is invalid");
    }
    if (seen.has(entryID)) continue;
    seen.add(entryID);
    normalized.push(entryID);
  }
  return normalized;
}

function parseEntryID(entryID: string): ParsedGalleryExportTarget {
  const target = parseFormulaBatchEntryID(entryID);
  if (!target || !target.attachmentKey || !target.resultID) {
    throw new Error(`Gallery result ID is invalid: ${entryID}`);
  }
  return { ...target, entryID };
}

function createResultSnapshot(
  resolved: Omit<ResolvedGalleryExportTarget, "resultSnapshot">,
  result: StoredFigureResult,
): string {
  const formulaCase = resolved.formulaCase;
  return JSON.stringify({
    attachmentKey: resolved.attachmentKey,
    attachmentTitle: resolved.attachmentTitle,
    documentItemKey: resolved.documentItemKey,
    documentTitle: resolved.documentTitle,
    formula:
      formulaCase === undefined
        ? undefined
        : {
            humanApproved: resolved.formulaHumanApproved,
            imageIdentity: formulaCase.imageIdentity,
            latex: resolved.latex,
            revision: formulaCase.revision,
            selectedCandidateId: formulaCase.selectedCandidateId,
            status: formulaCase.status,
            updatedAt: formulaCase.updatedAt,
          },
    result: {
      comment: result.comment,
      detectedComment: result.detectedComment,
      detectedRect: result.detectedRect,
      id: result.id,
      imageFile: result.imageFile,
      imagePath: result.imagePath,
      kind: result.kind,
      latex: result.latex,
      pageIndex: result.pageIndex,
      pageLabel: result.pageLabel,
      rect: result.rect,
      tag: result.tag,
    },
    sourceImage: resolved.imageStat,
  });
}

function normalizeImageStat(value: {
  lastModified: number;
  size: number;
}): GalleryExportImageStat {
  if (
    !Number.isFinite(value.size) ||
    value.size < 0 ||
    !Number.isFinite(value.lastModified) ||
    value.lastModified < 0
  ) {
    throw new Error("Gallery result image stat is invalid");
  }
  return { lastModified: value.lastModified, size: value.size };
}

function createTargetDirectory(target: ResolvedGalleryExportTarget): string {
  const document = sanitizeGalleryExportFilenameSegment(
    `${target.documentTitle} [${target.documentItemKey}]`,
    72,
  );
  const attachment = sanitizeGalleryExportFilenameSegment(
    `${target.attachmentTitle} [${target.attachmentKey}]`,
    72,
  );
  return `documents/${document}/${attachment}`;
}

function createResultFilenameBase(target: ResolvedGalleryExportTarget): string {
  const reference = target.paperReference
    ? sanitizeGalleryExportFilenameSegment(target.paperReference, 24)
    : undefined;
  const resultID = sanitizeGalleryExportFilenameSegment(
    target.resultID.length > 16 ? target.resultID.slice(-16) : target.resultID,
    16,
  );
  return sanitizeGalleryExportFilenameSegment(
    [
      target.kind,
      `p${target.pageLabel}`,
      ...(reference ? [reference] : []),
      resultID,
    ].join("-"),
    72,
  );
}

function claimArchivePath(path: string, paths: Set<string>): string {
  if (!paths.has(path)) {
    paths.add(path);
    return path;
  }
  const extensionIndex = path.lastIndexOf(".");
  const stem = extensionIndex < 0 ? path : path.slice(0, extensionIndex);
  const extension = extensionIndex < 0 ? "" : path.slice(extensionIndex);
  for (let suffix = 2; suffix <= 10_000; suffix++) {
    const candidate = `${stem}-${suffix}${extension}`;
    if (!paths.has(candidate)) {
      paths.add(candidate);
      return candidate;
    }
  }
  throw new Error("Gallery export contains too many duplicate filenames");
}

function formatGalleryExportSource(
  target: ResolvedGalleryExportTarget,
): string {
  return [
    target.documentTitle,
    `PDF: ${target.attachmentTitle}`,
    `Page: ${target.pageLabel}`,
    `Type: ${target.kind}`,
    ...(target.paperReference
      ? [`Original reference: ${target.paperReference}`]
      : []),
    `Zotero item: ${target.libraryID}:${target.documentItemKey}`,
    `Attachment: ${target.attachmentKey}`,
    `Result: ${target.resultID}`,
  ].join("\n");
}

function createArchiveFilename(now: Date): string {
  const timestamp = now
    .toISOString()
    .replace(/[-:]/g, "")
    .replace(/\.\d{3}Z$/, "Z")
    .replace("T", "-");
  return `formula-forge-results-${timestamp}.zip`;
}

function compareLoadedTargets(
  first: LoadedGalleryExportTarget,
  second: LoadedGalleryExportTarget,
): number {
  return (
    first.target.documentTitle.localeCompare(second.target.documentTitle) ||
    first.target.documentItemKey.localeCompare(second.target.documentItemKey) ||
    first.target.attachmentTitle.localeCompare(second.target.attachmentTitle) ||
    first.target.attachmentKey.localeCompare(second.target.attachmentKey) ||
    first.target.pageIndex - second.target.pageIndex ||
    first.target.kind.localeCompare(second.target.kind) ||
    first.target.resultID.localeCompare(second.target.resultID)
  );
}

async function sha256Hex(value: Uint8Array): Promise<string> {
  const cryptoObject = globalThis.crypto;
  if (!cryptoObject?.subtle) {
    throw new Error("SHA-256 is unavailable in this host");
  }
  const digest = await cryptoObject.subtle.digest("SHA-256", copyBytes(value));
  return [...new Uint8Array(digest)]
    .map((byte) => byte.toString(16).padStart(2, "0"))
    .join("");
}

function resolveLoweredLimit(
  requested: number | undefined,
  maximum: number,
): number {
  if (requested === undefined) return maximum;
  if (!Number.isInteger(requested) || requested < 1) {
    throw new Error("Gallery export limit is invalid");
  }
  return Math.min(requested, maximum);
}

function copyBytes(value: Uint8Array): Uint8Array {
  const copy = new Uint8Array(value.byteLength);
  copy.set(value);
  return copy;
}
