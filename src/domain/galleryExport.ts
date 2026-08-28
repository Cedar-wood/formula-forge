import type { FigureResultKind } from "./figureResults";
import type { FormulaCaseStatus } from "./formulaCases";

export const GALLERY_EXPORT_SCHEMA_VERSION = 1 as const;
export const GALLERY_EXPORT_MAX_ENTRIES = 1_000;
export const GALLERY_EXPORT_MAX_SOURCE_BYTES = 256 * 1024 * 1024;

export interface GalleryExportManifestEntry {
  attachmentKey: string;
  attachmentTitle: string;
  documentItemKey: string;
  documentTitle: string;
  formulaHumanApproved?: boolean;
  formulaStatus?: FormulaCaseStatus;
  imageBytes: number;
  imageFile: string;
  imageSha256: string;
  kind: FigureResultKind;
  latexBytes?: number;
  latexFile?: string;
  latexSha256?: string;
  libraryID: number;
  pageIndex: number;
  pageLabel: string;
  paperReference?: string;
  resultID: string;
}

export interface GalleryExportManifest {
  createdAt: string;
  entries: GalleryExportManifestEntry[];
  pluginVersion: string;
  schemaVersion: typeof GALLERY_EXPORT_SCHEMA_VERSION;
}

export interface GalleryExportReceipt {
  archiveBytes: number;
  entryCount: number;
  path: string;
  sourceBytes: number;
}

export interface GalleryLatexCopyResult {
  humanApproved: boolean;
  latex: string;
}

const INVALID_FILENAME_CHARACTERS = /[<>:"/\\|?*]/g;
const WINDOWS_RESERVED_FILENAME =
  /^(?:con|prn|aux|nul|com[1-9]|lpt[1-9])(?:\..*)?$/i;

/**
 * Keeps Unicode names readable while making one safe Windows/macOS path
 * segment. Archive paths use forward slashes separately and never pass
 * unsanitized titles or references to the ZIP codec.
 */
export function sanitizeGalleryExportFilenameSegment(
  value: string,
  maximumLength = 72,
): string {
  if (!Number.isInteger(maximumLength) || maximumLength < 1) {
    throw new Error("Filename segment maximum length is invalid");
  }
  let sanitized = Array.from(value.normalize("NFC"), (character) =>
    character.charCodeAt(0) <= 0x1f ? "_" : character,
  )
    .join("")
    .replace(INVALID_FILENAME_CHARACTERS, "_")
    .trim()
    .replace(/[ .]+$/g, "");
  if (!sanitized || sanitized === "." || sanitized === "..") sanitized = "_";
  if (WINDOWS_RESERVED_FILENAME.test(sanitized)) sanitized = `_${sanitized}`;
  if (sanitized.length > maximumLength) {
    sanitized = sanitized.slice(0, maximumLength).replace(/[ .]+$/g, "");
    if (/^[\uD800-\uDBFF]$/.test(sanitized.slice(-1))) {
      sanitized = sanitized.slice(0, -1);
    }
  }
  return sanitized || "_";
}
