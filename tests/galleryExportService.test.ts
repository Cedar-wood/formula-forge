import * as assert from "node:assert/strict";
import { createHash } from "node:crypto";
import { readFileSync } from "node:fs";
import test from "node:test";
import {
  GALLERY_EXPORT_SCHEMA_VERSION,
  sanitizeGalleryExportFilenameSegment,
  type GalleryExportManifest,
} from "../src/domain/galleryExport";
import {
  getFormulaLatexHash,
  type FormulaCase,
} from "../src/domain/formulaCases";
import type { GalleryExportPlatform } from "../src/platform/zotero/galleryExport";
import { readStoredZip } from "../src/services/portable/storedZip";
import {
  GalleryExportLimitError,
  GalleryExportService,
  GalleryExportTargetChangedError,
} from "../src/services/results/galleryExportService";
import type {
  StoredFigureResult,
  StoredFormulaCaseResult,
} from "../src/services/results/figureResultStore";

const CREATED_AT = "2026-08-27T03:04:05.000Z";
const PACKAGE_VERSION = (
  JSON.parse(readFileSync("package.json", "utf8")) as { version: string }
).version;

test("exports original PNGs with a safe schema-v1 manifest and approved TeX only", async () => {
  const fixture = createFixture();
  const service = fixture.createService();

  const receipt = await service.exportEntries([
    "1:ATTACH01:figure-1",
    "1:ATTACH01:formula-approved",
    "1:ATTACH01:formula-provisional",
  ]);

  assert.ok(receipt);
  assert.equal(receipt.entryCount, 3);
  assert.equal(fixture.writes.length, 1);
  const archive = fixture.writes[0].bytes;
  assert.equal(new DataView(archive.buffer).getUint16(8, true), 0);
  const files = readStoredZip(archive);
  const manifest = JSON.parse(
    new TextDecoder().decode(files.get("manifest.json")),
  ) as GalleryExportManifest;
  assert.equal(manifest.schemaVersion, GALLERY_EXPORT_SCHEMA_VERSION);
  assert.equal(manifest.pluginVersion, PACKAGE_VERSION);
  assert.equal(manifest.createdAt, CREATED_AT);
  assert.equal(manifest.entries.length, 3);

  for (const entry of manifest.entries) {
    const image = files.get(entry.imageFile);
    assert.ok(image, entry.imageFile);
    assert.equal(entry.imageSha256, sha256(image));
    assert.equal(entry.imageBytes, image.byteLength);
    assert.match(entry.imageFile, /^documents\//);
    assert.doesNotMatch(entry.imageFile, /[\\:]/);
  }
  assert.ok(
    manifest.entries.some(({ imageFile }) => imageFile.includes("论文_日本語")),
  );
  const approved = manifest.entries.find(
    ({ resultID }) => resultID === "formula-approved",
  );
  const provisional = manifest.entries.find(
    ({ resultID }) => resultID === "formula-provisional",
  );
  assert.equal(approved?.formulaHumanApproved, true);
  assert.equal(approved?.formulaStatus, "approved");
  assert.ok(approved?.latexFile);
  assert.equal(
    new TextDecoder().decode(files.get(approved!.latexFile!)),
    "E = mc^2",
  );
  assert.equal(approved?.latexSha256, sha256(files.get(approved!.latexFile!)!));
  assert.equal(provisional?.formulaHumanApproved, false);
  assert.equal(provisional?.formulaStatus, "provisional");
  assert.equal(provisional?.paperReference, "(2)");
  assert.equal(provisional?.latexFile, undefined);
  assert.equal(
    [...files.keys()].filter((path) => path.endsWith(".tex")).length,
    1,
  );

  const archiveText = new TextDecoder().decode(files.get("manifest.json"));
  assert.doesNotMatch(archiveText, /C:\\private/i);
  assert.doesNotMatch(archiveText, /api[-_]?key|providerRequest|base64/i);
  assert.deepEqual(
    [...files.get(approved!.imageFile)!],
    [...fixture.images.get("C:/private/formula-approved.png")!],
  );
});

test("uses picker cancellation without creating an output file", async () => {
  const fixture = createFixture();
  fixture.savePaths.splice(0, fixture.savePaths.length, undefined, undefined);
  const service = fixture.createService();

  assert.equal(await service.saveImageAs("1:ATTACH01:figure-1"), false);
  assert.equal(await service.exportEntries(["1:ATTACH01:figure-1"]), undefined);
  assert.equal(fixture.readPaths.length, 0);
  assert.equal(fixture.writes.length, 0);
});

test("copies original images, latest LaTeX, and sanitized source metadata", async () => {
  const fixture = createFixture();
  const service = fixture.createService();

  await service.copyImage("1:ATTACH01:figure-1");
  assert.deepEqual(
    [...fixture.copiedPngs[0]],
    [...fixture.images.get("C:/private/figure-1.png")!],
  );
  const copied = await service.copyLatex("1:ATTACH01:formula-approved");
  assert.deepEqual(copied, { humanApproved: true, latex: "E = mc^2" });
  assert.equal(fixture.copiedTexts.at(-1), "E = mc^2");
  const source = await service.copySource("1:ATTACH01:formula-approved");
  assert.match(source, /论文_日本語/);
  assert.match(source, /Page: 2/);
  assert.match(source, /Original reference: \(D1\)/);
  assert.equal(source.includes("C:/"), false);
  await assert.rejects(
    service.copyLatex("1:ATTACH01:figure-1"),
    /only available for formula/,
  );
});

test("enforces entry and raw-content limits before writing an archive", async () => {
  const entryFixture = createFixture();
  const entryLimited = entryFixture.createService({ maxEntries: 2 });
  await assert.rejects(
    entryLimited.exportEntries([
      "1:ATTACH01:figure-1",
      "1:ATTACH01:formula-approved",
      "1:ATTACH01:formula-provisional",
    ]),
    (error: unknown) =>
      error instanceof GalleryExportLimitError &&
      error.code === "too-many-entries",
  );
  assert.equal(entryFixture.pickerRequests.length, 0);

  const sizeFixture = createFixture();
  const sizeLimited = sizeFixture.createService({ maxSourceBytes: 3 });
  await assert.rejects(
    sizeLimited.exportEntries(["1:ATTACH01:figure-1"]),
    (error: unknown) =>
      error instanceof GalleryExportLimitError && error.code === "too-large",
  );
  assert.equal(sizeFixture.writes.length, 0);
});

test("revalidates a result after reading its image", async () => {
  const fixture = createFixture();
  const originalList = fixture.resultStore.list;
  let calls = 0;
  fixture.resultStore.list = async (item) => {
    const results = await originalList(item);
    calls++;
    if (calls >= 2) results[0].comment = "changed while copying";
    return results;
  };
  await assert.rejects(
    fixture.createService().copyImage("1:ATTACH01:figure-1"),
    GalleryExportTargetChangedError,
  );
  assert.equal(fixture.copiedPngs.length, 0);
});

test("rejects a source PNG whose size or mtime changes while it is read", async () => {
  const fixture = createFixture();
  fixture.setReadFileHook((path) => fixture.touchImage(path));

  await assert.rejects(
    fixture.createService().copyImage("1:ATTACH01:figure-1"),
    GalleryExportTargetChangedError,
  );
  assert.equal(fixture.copiedPngs.length, 0);
});

test("includes source PNG evidence in the second resolved snapshot", async () => {
  const fixture = createFixture();
  const originalList = fixture.resultStore.list;
  let calls = 0;
  fixture.resultStore.list = async (item) => {
    const results = await originalList(item);
    calls++;
    if (calls >= 2) fixture.touchImage("C:/private/figure-1.png");
    return results;
  };

  await assert.rejects(
    fixture.createService().copyImage("1:ATTACH01:figure-1"),
    GalleryExportTargetChangedError,
  );
  assert.equal(fixture.copiedPngs.length, 0);
});

test("sanitizes cross-platform filename segments while preserving Unicode", () => {
  assert.equal(
    sanitizeGalleryExportFilenameSegment(" 论文_日本語:第 1 图. "),
    "论文_日本語_第 1 图",
  );
  assert.equal(sanitizeGalleryExportFilenameSegment("CON"), "_CON");
  assert.equal(sanitizeGalleryExportFilenameSegment("../.."), ".._");
  assert.equal(sanitizeGalleryExportFilenameSegment("abcdef", 3), "abc");
});

function createFixture() {
  const documentItem = {
    getDisplayTitle: () => "论文_日本語: 光/电?研究",
    id: 10,
    key: "DOC00001",
  } as unknown as Zotero.Item;
  const attachment = {
    getDisplayTitle: () => "补充材料:最终版?.pdf",
    id: 20,
    isPDFAttachment: () => true,
    key: "ATTACH01",
    libraryID: 1,
    topLevelItem: documentItem,
  } as unknown as Zotero.Item;
  const results: StoredFigureResult[] = [
    storedResult("figure-1", "figure", 0, "C:/private/figure-1.png"),
    {
      ...storedResult(
        "formula-approved",
        "formula",
        1,
        "C:/private/formula-approved.png",
      ),
      detectedComment: "(D1)",
      latex: "E = mc^2",
    },
    {
      ...storedResult(
        "formula-provisional",
        "formula",
        2,
        "C:/private/formula-provisional.png",
      ),
      comment: ". (2)",
      latex: "x + y",
    },
  ];
  const approved = formulaCase("formula-approved", "E = mc^2", true);
  const provisional = formulaCase("formula-provisional", "x + y", false);
  const cases: StoredFormulaCaseResult[] = [
    { formulaCase: approved, result: results[1] },
    { formulaCase: provisional, result: results[2] },
  ];
  const images = new Map<string, Uint8Array>([
    ["C:/private/figure-1.png", Uint8Array.from([137, 80, 78, 71])],
    ["C:/private/formula-approved.png", Uint8Array.from([137, 80, 78, 71, 1])],
    [
      "C:/private/formula-provisional.png",
      Uint8Array.from([137, 80, 78, 71, 2]),
    ],
  ]);
  const imageModified = new Map(
    [...images].map(([path], index) => [path, 1_000 + index]),
  );
  let readFileHook: ((path: string) => void) | undefined;
  const copiedPngs: Uint8Array[] = [];
  const copiedTexts: string[] = [];
  const pickerRequests: Array<{ suggestedName: string; title: string }> = [];
  const readPaths: string[] = [];
  const savePaths: Array<string | undefined> = [
    "C:/exports/results.zip",
    "C:/exports/image.png",
  ];
  const writes: Array<{ bytes: Uint8Array; path: string }> = [];
  const platform: GalleryExportPlatform = {
    chooseSavePath: async (request) => {
      pickerRequests.push(request);
      return savePaths.shift();
    },
    copyPng: (bytes) => copiedPngs.push(Uint8Array.from(bytes)),
    copyText: (text) => copiedTexts.push(text),
    getAttachment: async (libraryID, key) =>
      libraryID === 1 && key === "ATTACH01" ? attachment : false,
    readFile: async (path) => {
      readPaths.push(path);
      readFileHook?.(path);
      const image = images.get(path);
      if (!image) throw new Error(`Missing image: ${path}`);
      return Uint8Array.from(image);
    },
    statFile: async (path) => {
      const image = images.get(path);
      const lastModified = imageModified.get(path);
      if (!image || lastModified === undefined) {
        throw new Error(`Missing image: ${path}`);
      }
      return { lastModified, size: image.byteLength };
    },
    writeFileAtomically: async (path, bytes) => {
      writes.push({ bytes: Uint8Array.from(bytes), path });
    },
  };
  const resultStore: {
    list(item: Zotero.Item): Promise<StoredFigureResult[]>;
    listFormulaCases(item: Zotero.Item): Promise<StoredFormulaCaseResult[]>;
  } = {
    list: async () => results.map((result) => ({ ...result })),
    listFormulaCases: async () =>
      cases.map((entry) => ({
        ...entry,
        formulaCase: { ...entry.formulaCase },
      })),
  };
  return {
    copiedPngs,
    copiedTexts,
    createService: (
      limits: {
        maxEntries?: number;
        maxSourceBytes?: number;
      } = {},
    ) =>
      new GalleryExportService(resultStore, {
        limits,
        now: () => new Date(CREATED_AT),
        platform,
        pluginVersion: PACKAGE_VERSION,
      }),
    images,
    pickerRequests,
    readPaths,
    resultStore,
    savePaths,
    setReadFileHook: (hook: (path: string) => void) => {
      readFileHook = hook;
    },
    touchImage: (path: string) => {
      const current = imageModified.get(path);
      if (current === undefined) throw new Error(`Missing image: ${path}`);
      imageModified.set(path, current + 1);
    },
    writes,
  };
}

function storedResult(
  id: string,
  kind: StoredFigureResult["kind"],
  pageIndex: number,
  imagePath: string,
): StoredFigureResult {
  return {
    comment: `${kind} ${pageIndex + 1}`,
    id,
    imageFile: `${id}.png`,
    imagePath,
    kind,
    pageIndex,
    pageLabel: String(pageIndex + 1),
    rect: [10, 20, 100, 80],
    tag: `${kind} ${pageIndex + 1}`,
  };
}

function formulaCase(
  resultId: string,
  latex: string,
  approved: boolean,
): FormulaCase {
  return {
    candidates: [
      {
        createdAt: CREATED_AT,
        id: "candidate-1",
        imageIdentity: `image-${resultId}`,
        latex,
        normalizedHash: getFormulaLatexHash(latex),
        source: "recognition",
      },
    ],
    createdAt: CREATED_AT,
    imageIdentity: `image-${resultId}`,
    resultId,
    revision: approved ? 2 : 1,
    reviews: approved
      ? [
          {
            candidateId: "candidate-1",
            createdAt: CREATED_AT,
            decision: "accept",
            id: "human-review-1",
            kind: "human",
          },
        ]
      : [],
    runs: [],
    schemaVersion: 1,
    selectedCandidateId: "candidate-1",
    status: approved ? "approved" : "provisional",
    updatedAt: CREATED_AT,
  };
}

function sha256(bytes: Uint8Array): string {
  return createHash("sha256").update(bytes).digest("hex");
}
