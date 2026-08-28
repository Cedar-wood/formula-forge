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
  readZipEntriesFromBytes(
    bytes: Buffer,
    label?: string,
    options?: { allowDirectoryEntries?: boolean },
  ): Array<{ isDirectory: boolean; name: string }>;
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

test("generic ZIP inspection can safely accept standard directory entries", async () => {
  const { readZipEntriesFromBytes } = (await importReleaseScript(
    "scripts/deterministic-zip.mjs",
  )) as DeterministicZipModule;
  const archive = createDirectoryOnlyZip("chrome/");
  assert.throws(
    () => readZipEntriesFromBytes(archive, "directory.zip"),
    /Unsafe ZIP entry name/,
  );
  assert.deepEqual(
    readZipEntriesFromBytes(archive, "directory.zip", {
      allowDirectoryEntries: true,
    }).map(({ isDirectory, name }) => ({ isDirectory, name })),
    [{ isDirectory: true, name: "chrome/" }],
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

function createDirectoryOnlyZip(entryName: string): Buffer {
  const name = Buffer.from(entryName, "utf8");
  const local = Buffer.alloc(30);
  local.writeUInt32LE(0x04034b50, 0);
  local.writeUInt16LE(20, 4);
  local.writeUInt16LE(name.length, 26);

  const central = Buffer.alloc(46);
  central.writeUInt32LE(0x02014b50, 0);
  central.writeUInt16LE(0x0314, 4);
  central.writeUInt16LE(20, 6);
  central.writeUInt16LE(name.length, 28);
  central.writeUInt32LE((0o40755 << 16) >>> 0, 38);

  const centralOffset = local.length + name.length;
  const centralSize = central.length + name.length;
  const end = Buffer.alloc(22);
  end.writeUInt32LE(0x06054b50, 0);
  end.writeUInt16LE(1, 8);
  end.writeUInt16LE(1, 10);
  end.writeUInt32LE(centralSize, 12);
  end.writeUInt32LE(centralOffset, 16);
  return Buffer.concat([local, name, central, name, end]);
}

function importReleaseScript(file: string): Promise<unknown> {
  return runtimeImport(pathToFileURL(path.resolve(file)).href);
}

// eslint-disable-next-line no-new-func -- keep this import native when esbuild bundles tests.
const runtimeImport = Function("specifier", "return import(specifier);") as (
  specifier: string,
) => Promise<unknown>;
