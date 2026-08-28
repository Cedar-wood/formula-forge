import * as assert from "node:assert/strict";
import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import * as path from "node:path";
import test from "node:test";
import { pathToFileURL } from "node:url";

interface DeterministicZipModule {
  createDeterministicZip(options: {
    epochSeconds: number;
    outputFile: string;
    prefix?: string;
    sourceDirectory: string;
  }): { entries: number; size: number };
  readZipEntries(file: string): Array<{
    crc: number;
    data: Buffer;
    dosDate: number;
    dosTime: number;
    flags: number;
    localCrc: number;
    method: number;
    name: string;
  }>;
  toDosDateTime(epochSeconds: number): { dosDate: number; dosTime: number };
}

test("deterministic ZIP rejects ambiguous or out-of-range epochs", async () => {
  const { toDosDateTime } = (await importReleaseScript(
    "scripts/deterministic-zip.mjs",
  )) as DeterministicZipModule;
  assert.throws(() => toDosDateTime(1.5), /Invalid ZIP epoch/);
  assert.throws(
    () => toDosDateTime(Date.UTC(2108, 0, 1) / 1000),
    /DOS timestamp range/,
  );
});

interface XpiValidationModule {
  validateDeterministicZipPolicy(
    entries: unknown[],
    metadata: { epochSeconds: number },
  ): void;
}

interface ReleaseCommonModule {
  sha256File(file: string): string;
}

test("deterministic ZIP ignores host mtimes and preserves lexical entry order", async () => {
  const { createDeterministicZip, readZipEntries } = (await importReleaseScript(
    "scripts/deterministic-zip.mjs",
  )) as DeterministicZipModule;
  const { sha256File } = (await importReleaseScript(
    "scripts/release-common.mjs",
  )) as ReleaseCommonModule;
  const root = mkdtempSync(path.join(tmpdir(), "formula-forge-zip-test-"));
  try {
    const source = path.join(root, "source");
    mkdirSync(path.join(source, "nested"), { recursive: true });
    writeFileSync(path.join(source, "z.txt"), "z\n");
    writeFileSync(path.join(source, "nested.txt"), "root\n");
    writeFileSync(path.join(source, "nested", "a.txt"), "a\n");
    const first = path.join(root, "first.zip");
    const second = path.join(root, "second.zip");
    createDeterministicZip({
      epochSeconds: 1_700_000_000,
      outputFile: first,
      sourceDirectory: source,
    });
    createDeterministicZip({
      epochSeconds: 1_700_000_000,
      outputFile: second,
      sourceDirectory: source,
    });
    assert.equal(sha256File(first), sha256File(second));
    const entries = readZipEntries(first);
    const { validateDeterministicZipPolicy } = (await importReleaseScript(
      "scripts/xpi-validation.mjs",
    )) as XpiValidationModule;
    assert.deepEqual(
      entries.map(({ name }: { name: string }) => name),
      ["nested.txt", "nested/a.txt", "z.txt"],
    );
    assert.equal(
      entries.every(
        ({ method }: { method: number }) => method === 0 || method === 8,
      ),
      true,
    );
    assert.equal(entries[0].data.toString("utf8"), "root\n");
    assert.equal(
      entries.every(({ flags }) => flags === 0x0800),
      true,
    );
    assert.equal(
      entries.every(({ crc, localCrc }) => crc === localCrc),
      true,
    );
    assert.doesNotThrow(() =>
      validateDeterministicZipPolicy(entries, {
        epochSeconds: 1_700_000_000,
      }),
    );
    assert.throws(
      () =>
        validateDeterministicZipPolicy(entries, {
          epochSeconds: 1_700_000_002,
        }),
      /SOURCE_DATE_EPOCH/,
    );
  } finally {
    rmSync(root, { force: true, recursive: true });
  }
});

test("ZIP reader rejects traversal names", async () => {
  const { createDeterministicZip } = (await importReleaseScript(
    "scripts/deterministic-zip.mjs",
  )) as DeterministicZipModule;
  const root = mkdtempSync(path.join(tmpdir(), "formula-forge-zip-safe-test-"));
  try {
    const source = path.join(root, "source");
    mkdirSync(source, { recursive: true });
    writeFileSync(path.join(source, "file.txt"), "safe");
    assert.throws(
      () =>
        createDeterministicZip({
          epochSeconds: 1_700_000_000,
          outputFile: path.join(root, "unsafe.zip"),
          prefix: "../unsafe",
          sourceDirectory: source,
        }),
      /Unsafe ZIP entry name/,
    );
  } finally {
    rmSync(root, { force: true, recursive: true });
  }
});

function importReleaseScript(file: string): Promise<unknown> {
  return runtimeImport(pathToFileURL(path.resolve(file)).href);
}

// eslint-disable-next-line no-new-func -- keep this import native when esbuild bundles tests.
const runtimeImport = Function("specifier", "return import(specifier);") as (
  specifier: string,
) => Promise<unknown>;
