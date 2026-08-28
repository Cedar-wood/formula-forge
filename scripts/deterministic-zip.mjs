import { constants, deflateRawSync, inflateRawSync } from "node:zlib";
import {
  lstatSync,
  mkdirSync,
  readFileSync,
  readdirSync,
  renameSync,
  rmSync,
  writeFileSync,
} from "node:fs";
import path from "node:path";

const LOCAL_FILE_HEADER = 0x04034b50;
const CENTRAL_DIRECTORY_HEADER = 0x02014b50;
const END_OF_CENTRAL_DIRECTORY = 0x06054b50;
const UTF8_FLAG = 0x0800;
const STORE_METHOD = 0;
const DEFLATE_METHOD = 8;
const MAX_UINT32 = 0xffffffff;
const CRC32_TABLE = createCrc32Table();

export function createDeterministicZip({
  sourceDirectory,
  outputFile,
  epochSeconds,
  prefix = "",
}) {
  const normalizedPrefix = normalizePrefix(prefix);
  const files = collectFiles(sourceDirectory);
  const { dosDate, dosTime } = toDosDateTime(epochSeconds);
  const localParts = [];
  const centralParts = [];
  let offset = 0;

  for (const relativePath of files) {
    const entryName = `${normalizedPrefix}${relativePath}`;
    assertSafeEntryName(entryName);
    const name = Buffer.from(entryName, "utf8");
    const data = readFileSync(
      path.join(sourceDirectory, ...relativePath.split("/")),
    );
    assertClassicZipSize(data.length, "entry size");
    const checksum = crc32(data);
    const deflated = deflateRawSync(data, {
      level: 9,
      memLevel: 9,
      strategy: constants.Z_DEFAULT_STRATEGY,
    });
    const method =
      deflated.length < data.length ? DEFLATE_METHOD : STORE_METHOD;
    const payload = method === DEFLATE_METHOD ? deflated : data;

    const localHeader = Buffer.alloc(30);
    localHeader.writeUInt32LE(LOCAL_FILE_HEADER, 0);
    localHeader.writeUInt16LE(20, 4);
    localHeader.writeUInt16LE(UTF8_FLAG, 6);
    localHeader.writeUInt16LE(method, 8);
    localHeader.writeUInt16LE(dosTime, 10);
    localHeader.writeUInt16LE(dosDate, 12);
    localHeader.writeUInt32LE(checksum, 14);
    localHeader.writeUInt32LE(payload.length, 18);
    localHeader.writeUInt32LE(data.length, 22);
    localHeader.writeUInt16LE(name.length, 26);
    localHeader.writeUInt16LE(0, 28);

    const centralHeader = Buffer.alloc(46);
    centralHeader.writeUInt32LE(CENTRAL_DIRECTORY_HEADER, 0);
    centralHeader.writeUInt16LE((3 << 8) | 20, 4);
    centralHeader.writeUInt16LE(20, 6);
    centralHeader.writeUInt16LE(UTF8_FLAG, 8);
    centralHeader.writeUInt16LE(method, 10);
    centralHeader.writeUInt16LE(dosTime, 12);
    centralHeader.writeUInt16LE(dosDate, 14);
    centralHeader.writeUInt32LE(checksum, 16);
    centralHeader.writeUInt32LE(payload.length, 20);
    centralHeader.writeUInt32LE(data.length, 24);
    centralHeader.writeUInt16LE(name.length, 28);
    centralHeader.writeUInt16LE(0, 30);
    centralHeader.writeUInt16LE(0, 32);
    centralHeader.writeUInt16LE(0, 34);
    centralHeader.writeUInt16LE(0, 36);
    centralHeader.writeUInt32LE((0o100644 << 16) >>> 0, 38);
    centralHeader.writeUInt32LE(offset, 42);

    localParts.push(localHeader, name, payload);
    centralParts.push(centralHeader, name);
    offset += localHeader.length + name.length + payload.length;
    assertClassicZipSize(offset, "archive offset");
  }

  const centralOffset = offset;
  const centralSize = centralParts.reduce(
    (total, part) => total + part.length,
    0,
  );
  assertClassicZipSize(centralSize, "central directory size");
  if (files.length > 0xffff)
    throw new Error("ZIP64 entry counts are unsupported");

  const end = Buffer.alloc(22);
  end.writeUInt32LE(END_OF_CENTRAL_DIRECTORY, 0);
  end.writeUInt16LE(0, 4);
  end.writeUInt16LE(0, 6);
  end.writeUInt16LE(files.length, 8);
  end.writeUInt16LE(files.length, 10);
  end.writeUInt32LE(centralSize, 12);
  end.writeUInt32LE(centralOffset, 16);
  end.writeUInt16LE(0, 20);

  const bytes = Buffer.concat([...localParts, ...centralParts, end]);
  mkdirSync(path.dirname(outputFile), { recursive: true });
  const temporary = `${outputFile}.part-${process.pid}`;
  rmSync(temporary, { force: true });
  writeFileSync(temporary, bytes);
  rmSync(outputFile, { force: true });
  renameSync(temporary, outputFile);
  return { entries: files.length, size: bytes.length };
}

export function readZipEntries(file) {
  return readZipEntriesFromBytes(readFileSync(file), String(file));
}

export function readZipEntriesFromBytes(
  bytes,
  label = "<ZIP bytes>",
  { allowDirectoryEntries = false } = {},
) {
  const archive = Buffer.from(bytes);
  const endOffset = findEndOfCentralDirectory(archive);
  const diskNumber = archive.readUInt16LE(endOffset + 4);
  const centralDirectoryDisk = archive.readUInt16LE(endOffset + 6);
  const entriesOnDisk = archive.readUInt16LE(endOffset + 8);
  const entryCount = archive.readUInt16LE(endOffset + 10);
  const centralSize = archive.readUInt32LE(endOffset + 12);
  const centralOffset = archive.readUInt32LE(endOffset + 16);
  const archiveCommentLength = archive.readUInt16LE(endOffset + 20);
  if (centralOffset + centralSize > endOffset) {
    throw new Error(`${label} has an invalid central directory`);
  }

  const entries = [];
  const names = new Set();
  let cursor = centralOffset;
  for (let index = 0; index < entryCount; index += 1) {
    if (archive.readUInt32LE(cursor) !== CENTRAL_DIRECTORY_HEADER) {
      throw new Error(`${label} has an invalid central-directory entry`);
    }
    const versionMadeBy = archive.readUInt16LE(cursor + 4);
    const versionNeeded = archive.readUInt16LE(cursor + 6);
    const flags = archive.readUInt16LE(cursor + 8);
    const method = archive.readUInt16LE(cursor + 10);
    const dosTime = archive.readUInt16LE(cursor + 12);
    const dosDate = archive.readUInt16LE(cursor + 14);
    const expectedCrc = archive.readUInt32LE(cursor + 16);
    const compressedSize = archive.readUInt32LE(cursor + 20);
    const uncompressedSize = archive.readUInt32LE(cursor + 24);
    const nameLength = archive.readUInt16LE(cursor + 28);
    const extraLength = archive.readUInt16LE(cursor + 30);
    const commentLength = archive.readUInt16LE(cursor + 32);
    const diskStart = archive.readUInt16LE(cursor + 34);
    const internalAttributes = archive.readUInt16LE(cursor + 36);
    const externalAttributes = archive.readUInt32LE(cursor + 38);
    const localOffset = archive.readUInt32LE(cursor + 42);
    const nameStart = cursor + 46;
    const name = archive
      .subarray(nameStart, nameStart + nameLength)
      .toString("utf8");
    const isDirectory = name.endsWith("/");
    if (isDirectory && allowDirectoryEntries) {
      assertSafeEntryName(name.slice(0, -1));
    } else {
      assertSafeEntryName(name);
    }
    if (names.has(name))
      throw new Error(`${label} contains duplicate entry ${name}`);
    names.add(name);

    if (archive.readUInt32LE(localOffset) !== LOCAL_FILE_HEADER) {
      throw new Error(`${label} has an invalid local header for ${name}`);
    }
    const localVersionNeeded = archive.readUInt16LE(localOffset + 4);
    const localFlags = archive.readUInt16LE(localOffset + 6);
    const localMethod = archive.readUInt16LE(localOffset + 8);
    const localDosTime = archive.readUInt16LE(localOffset + 10);
    const localDosDate = archive.readUInt16LE(localOffset + 12);
    const localCrc = archive.readUInt32LE(localOffset + 14);
    const localCompressedSize = archive.readUInt32LE(localOffset + 18);
    const localUncompressedSize = archive.readUInt32LE(localOffset + 22);
    const localNameLength = archive.readUInt16LE(localOffset + 26);
    const localExtraLength = archive.readUInt16LE(localOffset + 28);
    const localNameStart = localOffset + 30;
    const localName = archive
      .subarray(localNameStart, localNameStart + localNameLength)
      .toString("utf8");
    const dataStart = localOffset + 30 + localNameLength + localExtraLength;
    const compressed = archive.subarray(dataStart, dataStart + compressedSize);
    let data;
    if (method === STORE_METHOD) {
      data = Buffer.from(compressed);
    } else if (method === DEFLATE_METHOD) {
      data = inflateRawSync(compressed);
    } else {
      throw new Error(
        `${label} uses unsupported ZIP method ${method} for ${name}`,
      );
    }
    if (data.length !== uncompressedSize || crc32(data) !== expectedCrc) {
      throw new Error(`${label} failed integrity validation for ${name}`);
    }
    entries.push({
      commentLength,
      compressedData: compressed,
      compressedSize,
      crc: expectedCrc,
      data,
      diskStart,
      dosDate,
      dosTime,
      externalAttributes,
      extraLength,
      flags,
      internalAttributes,
      isDirectory,
      localCompressedSize,
      localCrc,
      localDosDate,
      localDosTime,
      localExtraLength,
      localFlags,
      localMethod,
      localName,
      localUncompressedSize,
      localVersionNeeded,
      method,
      name,
      uncompressedSize,
      versionMadeBy,
      versionNeeded,
    });
    cursor = nameStart + nameLength + extraLength + commentLength;
  }
  if (cursor !== centralOffset + centralSize) {
    throw new Error(
      `${label} central-directory length does not match its entries`,
    );
  }
  Object.defineProperty(entries, "archiveMetadata", {
    enumerable: false,
    value: {
      archiveCommentLength,
      archiveSize: archive.length,
      centralDirectoryDisk,
      centralOffset,
      centralSize,
      diskNumber,
      endOffset,
      entriesOnDisk,
      entryCount,
    },
  });
  return entries;
}

export function crc32(bytes) {
  let value = MAX_UINT32;
  for (const byte of bytes) {
    value = CRC32_TABLE[(value ^ byte) & 0xff] ^ (value >>> 8);
  }
  return (value ^ MAX_UINT32) >>> 0;
}

function collectFiles(directory, prefix = "") {
  return readdirSync(directory, { withFileTypes: true })
    .sort((left, right) => compareNames(left.name, right.name))
    .flatMap((entry) => {
      const relative = prefix ? `${prefix}/${entry.name}` : entry.name;
      const absolute = path.join(directory, entry.name);
      const metadata = lstatSync(absolute);
      if (metadata.isSymbolicLink()) {
        throw new Error(`Deterministic ZIP refuses symbolic link ${relative}`);
      }
      if (metadata.isDirectory()) return collectFiles(absolute, relative);
      if (!metadata.isFile()) {
        throw new Error(`Deterministic ZIP refuses non-file ${relative}`);
      }
      return [relative.replaceAll("\\", "/")];
    })
    .sort(compareNames);
}

function findEndOfCentralDirectory(archive) {
  const earliest = Math.max(0, archive.length - 0xffff - 22);
  for (let offset = archive.length - 22; offset >= earliest; offset -= 1) {
    if (archive.readUInt32LE(offset) === END_OF_CENTRAL_DIRECTORY)
      return offset;
  }
  throw new Error("ZIP end-of-central-directory record is missing");
}

function normalizePrefix(prefix) {
  if (!prefix) return "";
  const normalized = prefix.replaceAll("\\", "/").replace(/^\/+|\/+$/g, "");
  assertSafeEntryName(`${normalized}/placeholder`);
  return `${normalized}/`;
}

function assertSafeEntryName(name) {
  if (
    !name ||
    name.includes("\\") ||
    name.startsWith("/") ||
    /^[A-Za-z]:/.test(name) ||
    name
      .split("/")
      .some((segment) => !segment || segment === "." || segment === "..")
  ) {
    throw new Error(`Unsafe ZIP entry name: ${name}`);
  }
}

function assertClassicZipSize(value, label) {
  if (!Number.isSafeInteger(value) || value < 0 || value > MAX_UINT32) {
    throw new Error(`${label} requires unsupported ZIP64 encoding`);
  }
}

export function toDosDateTime(epochSeconds) {
  const seconds = Number(epochSeconds);
  if (!Number.isSafeInteger(seconds)) throw new Error("Invalid ZIP epoch");
  const supplied = new Date(seconds * 1000);
  if (!Number.isFinite(supplied.getTime()))
    throw new Error("Invalid ZIP epoch");
  const minimum = Date.UTC(1980, 0, 1, 0, 0, 0);
  const maximum = Date.UTC(2107, 11, 31, 23, 59, 59);
  if (supplied.getTime() > maximum) {
    throw new Error("ZIP epoch exceeds the classic DOS timestamp range");
  }
  const date = new Date(Math.max(supplied.getTime(), minimum));
  return {
    dosDate:
      ((date.getUTCFullYear() - 1980) << 9) |
      ((date.getUTCMonth() + 1) << 5) |
      date.getUTCDate(),
    dosTime:
      (date.getUTCHours() << 11) |
      (date.getUTCMinutes() << 5) |
      Math.floor(date.getUTCSeconds() / 2),
  };
}

function createCrc32Table() {
  return Uint32Array.from({ length: 256 }, (_, index) => {
    let value = index;
    for (let bit = 0; bit < 8; bit += 1) {
      value = value & 1 ? 0xedb88320 ^ (value >>> 1) : value >>> 1;
    }
    return value >>> 0;
  });
}

function compareNames(left, right) {
  return left < right ? -1 : left > right ? 1 : 0;
}
