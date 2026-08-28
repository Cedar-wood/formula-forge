import * as assert from "node:assert/strict";
import test from "node:test";
import {
  getFormulaLatexHash,
  type FormulaCase,
} from "../src/domain/formulaCases";
import {
  createZfigPackage,
  importZfigPackage,
} from "../src/services/portable/zfigPackage";
import {
  createStoredZip,
  readStoredZip,
} from "../src/services/portable/storedZip";

function formulaCase(
  status: FormulaCase["status"] = "provisional",
): FormulaCase {
  return {
    candidates: [
      {
        createdAt: "2026-08-27T00:00:00.000Z",
        id: "candidate-1",
        imageIdentity: "image-identity-1",
        latex: "x^2 + y^2",
        normalizedHash: getFormulaLatexHash("x^2 + y^2"),
        source: "recognition",
      },
    ],
    createdAt: "2026-08-27T00:00:00.000Z",
    imageIdentity: "image-identity-1",
    resultId: "formula-1",
    revision: status === "approved" ? 2 : 1,
    reviews:
      status === "approved"
        ? [
            {
              candidateId: "candidate-1",
              createdAt: "2026-08-27T00:00:01.000Z",
              decision: "accept",
              id: "review-1",
              kind: "human",
            },
          ]
        : [],
    runs: [],
    schemaVersion: 1,
    selectedCandidateId: "candidate-1",
    status,
    updatedAt: "2026-08-27T00:00:00.000Z",
  };
}

test("round-trips a review-task package with verified files", async () => {
  const archive = await createZfigPackage({
    createdAt: "2026-08-27T00:00:00.000Z",
    entries: [
      {
        formulaCase: formulaCase(),
        image: new Uint8Array([137, 80, 78, 71]),
        pageIndex: 2,
        pageLabel: "3",
        rect: [1, 2, 30, 40],
        sourceId: "source-1",
        tag: "Formula 1",
      },
    ],
    generator: "PDF Figure 2.0.0",
    packageId: "package-1",
    purpose: "review-task",
    sources: [
      {
        attachmentKey: "ABC123",
        documentFingerprint: "sha256-document",
        id: "source-1",
        libraryID: 1,
        title: "Paper",
      },
    ],
  });
  const imported = await importZfigPackage(archive);
  assert.equal(imported.manifest.purpose, "review-task");
  assert.equal(imported.entries[0].formulaCase.status, "provisional");
  assert.deepEqual([...imported.entries[0].image], [137, 80, 78, 71]);
});

test("final-results requires an approved case", async () => {
  await assert.rejects(
    createZfigPackage({
      entries: [
        {
          formulaCase: formulaCase(),
          image: new Uint8Array([1]),
          pageIndex: 0,
          pageLabel: "1",
          rect: [0, 0, 1, 1],
          sourceId: "source-1",
          tag: "Formula",
        },
      ],
      generator: "test",
      packageId: "package-1",
      purpose: "final-results",
      sources: [{ documentFingerprint: "document", id: "source-1" }],
    }),
    /not exportable/,
  );
});

test("rejects unsafe paths, CRC changes, and unreferenced entries", async () => {
  assert.throws(
    () => createStoredZip([{ data: new Uint8Array([1]), path: "../secret" }]),
    /Unsafe archive path/,
  );
  const zip = createStoredZip([
    { data: new Uint8Array([1, 2, 3]), path: "safe.bin" },
  ]);
  zip[38] ^= 1;
  assert.throws(() => readStoredZip(zip), /integrity check failed/);

  const packageArchive = await createZfigPackage({
    entries: [
      {
        formulaCase: formulaCase("approved"),
        image: new Uint8Array([1]),
        pageIndex: 0,
        pageLabel: "1",
        rect: [0, 0, 1, 1],
        sourceId: "source-1",
        tag: "Formula",
      },
    ],
    generator: "test",
    packageId: "package-1",
    purpose: "final-results",
    sources: [{ documentFingerprint: "document", id: "source-1" }],
  });
  const files = readStoredZip(packageArchive);
  files.set("extra.txt", new Uint8Array([1]));
  const withExtra = createStoredZip(
    [...files].map(([path, data]) => ({ data, path })),
  );
  await assert.rejects(importZfigPackage(withExtra), /unreferenced files/);
});
