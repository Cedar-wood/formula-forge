import type { Rect } from "../../domain/layout";
import {
  isFormulaCaseHumanApproved,
  type FormulaCase,
} from "../../domain/formulaCases";
import {
  decodeFormulaCase,
  serializeFormulaCase,
} from "../formula/cases/formulaCaseCodec";
import {
  assertSafeArchivePath,
  createStoredZip,
  readStoredZip,
  type StoredZipReadLimits,
} from "./storedZip";

export const ZFIG_PACKAGE_SCHEMA_VERSION = 1 as const;

export type ZfigPackagePurpose = "review-task" | "final-results";

export interface ZfigSourceReference {
  attachmentKey?: string;
  documentFingerprint: string;
  id: string;
  libraryID?: number;
  title?: string;
}

export interface ZfigFormulaEntry {
  caseFile: string;
  caseSha256: string;
  imageFile: string;
  imageIdentity: string;
  imageSha256: string;
  pageIndex: number;
  pageLabel: string;
  rect: Rect;
  resultId: string;
  sourceId: string;
  tag: string;
}

export interface ZfigPackageManifest {
  createdAt: string;
  entries: ZfigFormulaEntry[];
  generator: string;
  packageId: string;
  purpose: ZfigPackagePurpose;
  schemaVersion: typeof ZFIG_PACKAGE_SCHEMA_VERSION;
  sources: ZfigSourceReference[];
}

export interface ZfigFormulaInput {
  formulaCase: FormulaCase;
  image: Uint8Array;
  pageIndex: number;
  pageLabel: string;
  rect: Rect;
  sourceId: string;
  tag: string;
}

export interface CreateZfigPackageInput {
  createdAt?: string;
  entries: readonly ZfigFormulaInput[];
  generator: string;
  packageId: string;
  purpose: ZfigPackagePurpose;
  sources: readonly ZfigSourceReference[];
}

export interface ImportedZfigFormula {
  entry: ZfigFormulaEntry;
  formulaCase: FormulaCase;
  image: Uint8Array;
}

export interface ImportedZfigPackage {
  entries: ImportedZfigFormula[];
  manifest: ZfigPackageManifest;
}

export async function createZfigPackage(
  input: CreateZfigPackageInput,
): Promise<Uint8Array> {
  const createdAt = input.createdAt ?? new Date().toISOString();
  assertTimestamp(createdAt, "createdAt");
  assertIdentifier(input.packageId, "packageId");
  assertNonEmpty(input.generator, "generator", 200);
  if (input.purpose !== "review-task" && input.purpose !== "final-results") {
    throw new Error("Unsupported .zfig package purpose");
  }
  if (!input.entries.length)
    throw new Error(".zfig package has no formula entries");

  const sources = input.sources.map(normalizeSource);
  const sourceIds = new Set(sources.map(({ id }) => id));
  if (sourceIds.size !== sources.length)
    throw new Error(".zfig source IDs are not unique");

  const encoder = new TextEncoder();
  const archiveEntries: Array<{ data: Uint8Array; path: string }> = [];
  const manifestEntries: ZfigFormulaEntry[] = [];
  const identities = new Set<string>();
  for (const inputEntry of input.entries) {
    const resultId = inputEntry.formulaCase.resultId;
    assertIdentifier(resultId, "resultId");
    if (!sourceIds.has(inputEntry.sourceId)) {
      throw new Error(
        `.zfig entry references an unknown source: ${inputEntry.sourceId}`,
      );
    }
    const identityKey = `${inputEntry.sourceId}:${resultId}`;
    if (identities.has(identityKey))
      throw new Error(`Duplicate .zfig formula: ${identityKey}`);
    identities.add(identityKey);
    if (
      inputEntry.formulaCase.imageIdentity === "" ||
      inputEntry.formulaCase.status === "stale" ||
      (input.purpose === "final-results" &&
        !isFormulaCaseHumanApproved(inputEntry.formulaCase))
    ) {
      throw new Error(`Formula case is not exportable: ${resultId}`);
    }
    if (!inputEntry.image.byteLength)
      throw new Error(`Formula image is empty: ${resultId}`);
    assertRect(inputEntry.rect);
    assertPage(inputEntry.pageIndex, inputEntry.pageLabel);
    assertNonEmpty(inputEntry.tag, "tag", 500);

    const caseFile = `cases/${inputEntry.sourceId}/${resultId}.json`;
    const imageFile = `images/${inputEntry.sourceId}/${resultId}.png`;
    assertSafeArchivePath(caseFile);
    assertSafeArchivePath(imageFile);
    const caseBytes = encoder.encode(
      serializeFormulaCase(inputEntry.formulaCase),
    );
    const imageBytes = copyBytes(inputEntry.image);
    manifestEntries.push({
      caseFile,
      caseSha256: await sha256Hex(caseBytes),
      imageFile,
      imageIdentity: inputEntry.formulaCase.imageIdentity,
      imageSha256: await sha256Hex(imageBytes),
      pageIndex: inputEntry.pageIndex,
      pageLabel: inputEntry.pageLabel,
      rect: [...inputEntry.rect] as Rect,
      resultId,
      sourceId: inputEntry.sourceId,
      tag: inputEntry.tag,
    });
    archiveEntries.push(
      { data: caseBytes, path: caseFile },
      { data: imageBytes, path: imageFile },
    );
  }

  const manifest: ZfigPackageManifest = {
    createdAt,
    entries: manifestEntries.sort(compareFormulaEntries),
    generator: input.generator.trim(),
    packageId: input.packageId,
    purpose: input.purpose,
    schemaVersion: ZFIG_PACKAGE_SCHEMA_VERSION,
    sources: sources.sort((left, right) => left.id.localeCompare(right.id)),
  };
  archiveEntries.unshift({
    data: encoder.encode(JSON.stringify(manifest)),
    path: "manifest.json",
  });
  return createStoredZip(archiveEntries);
}

export async function importZfigPackage(
  archive: Uint8Array,
  limits: StoredZipReadLimits = {},
): Promise<ImportedZfigPackage> {
  const files = readStoredZip(archive, limits);
  const manifestBytes = files.get("manifest.json");
  if (!manifestBytes) throw new Error(".zfig manifest.json is missing");
  const manifest = decodeManifest(
    new TextDecoder("utf-8", { fatal: true }).decode(manifestBytes),
  );
  const expectedPaths = new Set(["manifest.json"]);
  const imported: ImportedZfigFormula[] = [];
  for (const entry of manifest.entries) {
    expectedPaths.add(entry.caseFile);
    expectedPaths.add(entry.imageFile);
    const caseBytes = files.get(entry.caseFile);
    const image = files.get(entry.imageFile);
    if (!caseBytes || !image)
      throw new Error(`.zfig entry file is missing: ${entry.resultId}`);
    if (
      (await sha256Hex(caseBytes)) !== entry.caseSha256 ||
      (await sha256Hex(image)) !== entry.imageSha256
    ) {
      throw new Error(`.zfig SHA-256 check failed: ${entry.resultId}`);
    }
    const formulaCase = decodeFormulaCase(
      new TextDecoder("utf-8", { fatal: true }).decode(caseBytes),
      entry.resultId,
    );
    if (
      formulaCase.imageIdentity !== entry.imageIdentity ||
      formulaCase.status === "stale" ||
      (manifest.purpose === "final-results" &&
        !isFormulaCaseHumanApproved(formulaCase))
    ) {
      throw new Error(`.zfig formula state is inconsistent: ${entry.resultId}`);
    }
    imported.push({ entry, formulaCase, image: copyBytes(image) });
  }
  if ([...files.keys()].some((path) => !expectedPaths.has(path))) {
    throw new Error(".zfig archive contains unreferenced files");
  }
  return { entries: imported, manifest };
}

function decodeManifest(source: string): ZfigPackageManifest {
  let parsed: unknown;
  try {
    parsed = JSON.parse(source) as unknown;
  } catch {
    throw new Error(".zfig manifest contains invalid JSON");
  }
  if (
    !isRecord(parsed) ||
    parsed.schemaVersion !== ZFIG_PACKAGE_SCHEMA_VERSION
  ) {
    throw new Error(".zfig manifest schema is unsupported");
  }
  if (
    (parsed.purpose !== "review-task" && parsed.purpose !== "final-results") ||
    !isTimestamp(parsed.createdAt) ||
    !isIdentifier(parsed.packageId) ||
    !isNonEmpty(parsed.generator, 200) ||
    !Array.isArray(parsed.sources) ||
    !parsed.sources.length ||
    !Array.isArray(parsed.entries) ||
    !parsed.entries.length
  ) {
    throw new Error(".zfig manifest structure is invalid");
  }
  const sources = parsed.sources.map(parseSource);
  const sourceIds = new Set(sources.map(({ id }) => id));
  if (sourceIds.size !== sources.length)
    throw new Error(".zfig source IDs are not unique");
  const identities = new Set<string>();
  const paths = new Set<string>();
  const entries = parsed.entries.map((value) => {
    const entry = parseEntry(value);
    if (!sourceIds.has(entry.sourceId))
      throw new Error(".zfig entry source is unknown");
    const identity = `${entry.sourceId}:${entry.resultId}`;
    if (identities.has(identity))
      throw new Error(".zfig formula entries are duplicated");
    identities.add(identity);
    for (const path of [entry.caseFile, entry.imageFile]) {
      if (paths.has(path)) throw new Error(".zfig file paths are duplicated");
      paths.add(path);
    }
    return entry;
  });
  return {
    createdAt: parsed.createdAt,
    entries,
    generator: parsed.generator.trim(),
    packageId: parsed.packageId,
    purpose: parsed.purpose,
    schemaVersion: ZFIG_PACKAGE_SCHEMA_VERSION,
    sources,
  };
}

function parseSource(value: unknown): ZfigSourceReference {
  if (!isRecord(value)) throw new Error(".zfig source is invalid");
  return normalizeSource(value as unknown as ZfigSourceReference);
}

function normalizeSource(value: ZfigSourceReference): ZfigSourceReference {
  assertIdentifier(value.id, "source ID");
  assertNonEmpty(value.documentFingerprint, "document fingerprint", 500);
  if (value.title !== undefined)
    assertNonEmpty(value.title, "source title", 1_000);
  if (value.attachmentKey !== undefined)
    assertIdentifier(value.attachmentKey, "attachment key");
  if (
    value.libraryID !== undefined &&
    (!Number.isInteger(value.libraryID) || value.libraryID < 0)
  ) {
    throw new Error(".zfig source library ID is invalid");
  }
  return {
    documentFingerprint: value.documentFingerprint.trim(),
    id: value.id,
    ...(value.attachmentKey === undefined
      ? {}
      : { attachmentKey: value.attachmentKey }),
    ...(value.libraryID === undefined ? {} : { libraryID: value.libraryID }),
    ...(value.title === undefined ? {} : { title: value.title.trim() }),
  };
}

function parseEntry(value: unknown): ZfigFormulaEntry {
  if (!isRecord(value)) throw new Error(".zfig formula entry is invalid");
  for (const field of ["caseFile", "imageFile"] as const) {
    if (typeof value[field] !== "string")
      throw new Error(".zfig file path is invalid");
    assertSafeArchivePath(value[field] as string);
  }
  if (
    !isSha256(value.caseSha256) ||
    !isSha256(value.imageSha256) ||
    !isIdentifier(value.resultId) ||
    !isIdentifier(value.sourceId) ||
    !isNonEmpty(value.imageIdentity, 10_000) ||
    !Number.isInteger(value.pageIndex) ||
    (value.pageIndex as number) < 0 ||
    !isNonEmpty(value.pageLabel, 100) ||
    !isNonEmpty(value.tag, 500) ||
    !isRect(value.rect)
  ) {
    throw new Error(".zfig formula entry structure is invalid");
  }
  return {
    caseFile: value.caseFile as string,
    caseSha256: value.caseSha256,
    imageFile: value.imageFile as string,
    imageIdentity: value.imageIdentity,
    imageSha256: value.imageSha256,
    pageIndex: value.pageIndex as number,
    pageLabel: value.pageLabel,
    rect: [...value.rect] as Rect,
    resultId: value.resultId,
    sourceId: value.sourceId,
    tag: value.tag,
  };
}

async function sha256Hex(value: Uint8Array): Promise<string> {
  const cryptoObject = globalThis.crypto;
  if (!cryptoObject?.subtle)
    throw new Error("SHA-256 is unavailable in this host");
  const digest = await cryptoObject.subtle.digest("SHA-256", copyBytes(value));
  return [...new Uint8Array(digest)]
    .map((byte) => byte.toString(16).padStart(2, "0"))
    .join("");
}

function compareFormulaEntries(
  left: ZfigFormulaEntry,
  right: ZfigFormulaEntry,
): number {
  return (
    left.sourceId.localeCompare(right.sourceId) ||
    left.resultId.localeCompare(right.resultId)
  );
}

function assertRect(value: readonly number[]): asserts value is Rect {
  if (!isRect(value)) throw new Error(".zfig formula rectangle is invalid");
}

function isRect(value: unknown): value is Rect {
  return (
    Array.isArray(value) &&
    value.length === 4 &&
    value.every(
      (coordinate) =>
        typeof coordinate === "number" && Number.isFinite(coordinate),
    ) &&
    value[0] < value[2] &&
    value[1] < value[3]
  );
}

function assertPage(pageIndex: number, pageLabel: string): void {
  if (!Number.isInteger(pageIndex) || pageIndex < 0)
    throw new Error(".zfig page index is invalid");
  assertNonEmpty(pageLabel, "page label", 100);
}

function assertIdentifier(
  value: unknown,
  name: string,
): asserts value is string {
  if (!isIdentifier(value)) throw new Error(`.zfig ${name} is invalid`);
}

function isIdentifier(value: unknown): value is string {
  return (
    typeof value === "string" && /^[A-Za-z0-9][A-Za-z0-9_-]{0,127}$/.test(value)
  );
}

function assertNonEmpty(
  value: unknown,
  name: string,
  maximum: number,
): asserts value is string {
  if (!isNonEmpty(value, maximum)) throw new Error(`.zfig ${name} is invalid`);
}

function isNonEmpty(value: unknown, maximum: number): value is string {
  return (
    typeof value === "string" &&
    value.trim().length > 0 &&
    value.length <= maximum
  );
}

function assertTimestamp(
  value: unknown,
  name: string,
): asserts value is string {
  if (!isTimestamp(value)) throw new Error(`.zfig ${name} is invalid`);
}

function isTimestamp(value: unknown): value is string {
  return typeof value === "string" && Number.isFinite(Date.parse(value));
}

function isSha256(value: unknown): value is string {
  return typeof value === "string" && /^[a-f0-9]{64}$/.test(value);
}

function isRecord(value: unknown): value is Record<string, unknown> {
  return typeof value === "object" && value !== null && !Array.isArray(value);
}

function copyBytes(value: Uint8Array): Uint8Array {
  const copy = new Uint8Array(value.byteLength);
  copy.set(value);
  return copy;
}
