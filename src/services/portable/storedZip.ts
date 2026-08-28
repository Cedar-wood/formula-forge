const LOCAL_FILE_HEADER_SIGNATURE = 0x04034b50;
const CENTRAL_DIRECTORY_SIGNATURE = 0x02014b50;
const END_OF_CENTRAL_DIRECTORY_SIGNATURE = 0x06054b50;
const UTF8_FLAG = 0x0800;
const STORE_METHOD = 0;
const MAX_UINT16 = 0xffff;
const MAX_UINT32 = 0xffffffff;

export interface StoredZipEntry {
  data: Uint8Array;
  path: string;
}

export interface StoredZipReadLimits {
  maxArchiveBytes?: number;
  maxEntries?: number;
  maxEntryBytes?: number;
  maxTotalBytes?: number;
}

const DEFAULT_LIMITS: Required<StoredZipReadLimits> = {
  maxArchiveBytes: 512 * 1024 * 1024,
  maxEntries: 5_000,
  maxEntryBytes: 128 * 1024 * 1024,
  maxTotalBytes: 1024 * 1024 * 1024,
};

interface CentralDirectoryEntry {
  compressedSize: number;
  crc32: number;
  flags: number;
  localHeaderOffset: number;
  method: number;
  path: string;
  uncompressedSize: number;
}

/**
 * Builds a standards-compliant ZIP using the STORE method. Formula crops are
 * already PNG-compressed, and avoiding a compressor keeps this codec portable
 * across Zotero, Tauri, and Android hosts.
 */
export function createStoredZip(
  entries: readonly StoredZipEntry[],
): Uint8Array {
  if (!entries.length) throw new Error("ZIP archive has no entries");
  if (entries.length > MAX_UINT16)
    throw new Error("ZIP archive has too many entries");

  const encoder = new TextEncoder();
  const seen = new Set<string>();
  const localParts: Uint8Array[] = [];
  const centralParts: Uint8Array[] = [];
  let localOffset = 0;

  for (const entry of entries) {
    assertSafeArchivePath(entry.path);
    if (seen.has(entry.path))
      throw new Error(`Duplicate ZIP entry: ${entry.path}`);
    seen.add(entry.path);
    const name = encoder.encode(entry.path);
    if (name.byteLength > MAX_UINT16)
      throw new Error("ZIP entry path is too long");
    if (entry.data.byteLength > MAX_UINT32)
      throw new Error("ZIP entry is too large");

    const checksum = crc32(entry.data);
    const localHeader = new Uint8Array(30 + name.byteLength);
    const localView = new DataView(localHeader.buffer);
    localView.setUint32(0, LOCAL_FILE_HEADER_SIGNATURE, true);
    localView.setUint16(4, 20, true);
    localView.setUint16(6, UTF8_FLAG, true);
    localView.setUint16(8, STORE_METHOD, true);
    localView.setUint32(14, checksum, true);
    localView.setUint32(18, entry.data.byteLength, true);
    localView.setUint32(22, entry.data.byteLength, true);
    localView.setUint16(26, name.byteLength, true);
    localHeader.set(name, 30);
    localParts.push(localHeader, entry.data);

    const centralHeader = new Uint8Array(46 + name.byteLength);
    const centralView = new DataView(centralHeader.buffer);
    centralView.setUint32(0, CENTRAL_DIRECTORY_SIGNATURE, true);
    centralView.setUint16(4, 20, true);
    centralView.setUint16(6, 20, true);
    centralView.setUint16(8, UTF8_FLAG, true);
    centralView.setUint16(10, STORE_METHOD, true);
    centralView.setUint32(16, checksum, true);
    centralView.setUint32(20, entry.data.byteLength, true);
    centralView.setUint32(24, entry.data.byteLength, true);
    centralView.setUint16(28, name.byteLength, true);
    centralView.setUint32(42, localOffset, true);
    centralHeader.set(name, 46);
    centralParts.push(centralHeader);

    localOffset = checkedUint32(
      localOffset + localHeader.byteLength + entry.data.byteLength,
    );
  }

  const centralDirectory = concatBytes(centralParts);
  const end = new Uint8Array(22);
  const endView = new DataView(end.buffer);
  endView.setUint32(0, END_OF_CENTRAL_DIRECTORY_SIGNATURE, true);
  endView.setUint16(8, entries.length, true);
  endView.setUint16(10, entries.length, true);
  endView.setUint32(12, centralDirectory.byteLength, true);
  endView.setUint32(16, localOffset, true);
  return concatBytes([...localParts, centralDirectory, end]);
}

export function readStoredZip(
  archive: Uint8Array,
  limits: StoredZipReadLimits = {},
): Map<string, Uint8Array> {
  const resolved = { ...DEFAULT_LIMITS, ...limits };
  if (!archive.byteLength || archive.byteLength > resolved.maxArchiveBytes) {
    throw new Error("ZIP archive size is invalid");
  }
  const bytes = copyBytes(archive);
  const view = new DataView(bytes.buffer);
  const endOffset = findEndOfCentralDirectory(view);
  const disk = view.getUint16(endOffset + 4, true);
  const centralDisk = view.getUint16(endOffset + 6, true);
  const diskEntries = view.getUint16(endOffset + 8, true);
  const totalEntries = view.getUint16(endOffset + 10, true);
  const centralSize = view.getUint32(endOffset + 12, true);
  const centralOffset = view.getUint32(endOffset + 16, true);
  const commentLength = view.getUint16(endOffset + 20, true);
  if (
    disk !== 0 ||
    centralDisk !== 0 ||
    diskEntries !== totalEntries ||
    totalEntries === 0 ||
    totalEntries > resolved.maxEntries ||
    endOffset + 22 + commentLength !== bytes.byteLength ||
    centralOffset + centralSize !== endOffset
  ) {
    throw new Error("ZIP central directory is invalid or unsupported");
  }

  const decoder = new TextDecoder("utf-8", { fatal: true });
  const centralEntries: CentralDirectoryEntry[] = [];
  const paths = new Set<string>();
  let cursor = centralOffset;
  let totalBytes = 0;
  for (let index = 0; index < totalEntries; index++) {
    requireRange(bytes, cursor, 46);
    if (view.getUint32(cursor, true) !== CENTRAL_DIRECTORY_SIGNATURE) {
      throw new Error("ZIP central directory entry is invalid");
    }
    const flags = view.getUint16(cursor + 8, true);
    const method = view.getUint16(cursor + 10, true);
    const checksum = view.getUint32(cursor + 16, true);
    const compressedSize = view.getUint32(cursor + 20, true);
    const uncompressedSize = view.getUint32(cursor + 24, true);
    const nameLength = view.getUint16(cursor + 28, true);
    const extraLength = view.getUint16(cursor + 30, true);
    const entryCommentLength = view.getUint16(cursor + 32, true);
    const diskStart = view.getUint16(cursor + 34, true);
    const localHeaderOffset = view.getUint32(cursor + 42, true);
    requireRange(
      bytes,
      cursor + 46,
      nameLength + extraLength + entryCommentLength,
    );
    const path = decoder.decode(
      bytes.subarray(cursor + 46, cursor + 46 + nameLength),
    );
    assertSafeArchivePath(path);
    if (
      paths.has(path) ||
      diskStart !== 0 ||
      (flags & 0x0001) !== 0 ||
      (flags & 0x0008) !== 0 ||
      (flags & UTF8_FLAG) === 0 ||
      method !== STORE_METHOD ||
      compressedSize !== uncompressedSize ||
      uncompressedSize > resolved.maxEntryBytes
    ) {
      throw new Error(`ZIP entry is invalid or unsupported: ${path}`);
    }
    totalBytes += uncompressedSize;
    if (totalBytes > resolved.maxTotalBytes) {
      throw new Error("ZIP archive expands beyond the allowed size");
    }
    paths.add(path);
    centralEntries.push({
      compressedSize,
      crc32: checksum,
      flags,
      localHeaderOffset,
      method,
      path,
      uncompressedSize,
    });
    cursor += 46 + nameLength + extraLength + entryCommentLength;
  }
  if (cursor !== centralOffset + centralSize) {
    throw new Error("ZIP central directory size does not match its entries");
  }

  const result = new Map<string, Uint8Array>();
  for (const entry of centralEntries) {
    requireRange(bytes, entry.localHeaderOffset, 30);
    if (
      view.getUint32(entry.localHeaderOffset, true) !==
      LOCAL_FILE_HEADER_SIGNATURE
    ) {
      throw new Error(`ZIP local header is invalid: ${entry.path}`);
    }
    const flags = view.getUint16(entry.localHeaderOffset + 6, true);
    const method = view.getUint16(entry.localHeaderOffset + 8, true);
    const checksum = view.getUint32(entry.localHeaderOffset + 14, true);
    const compressedSize = view.getUint32(entry.localHeaderOffset + 18, true);
    const uncompressedSize = view.getUint32(entry.localHeaderOffset + 22, true);
    const nameLength = view.getUint16(entry.localHeaderOffset + 26, true);
    const extraLength = view.getUint16(entry.localHeaderOffset + 28, true);
    requireRange(bytes, entry.localHeaderOffset + 30, nameLength + extraLength);
    const localPath = decoder.decode(
      bytes.subarray(
        entry.localHeaderOffset + 30,
        entry.localHeaderOffset + 30 + nameLength,
      ),
    );
    const dataOffset = entry.localHeaderOffset + 30 + nameLength + extraLength;
    requireRange(bytes, dataOffset, compressedSize);
    const data = bytes.slice(dataOffset, dataOffset + compressedSize);
    if (
      localPath !== entry.path ||
      flags !== entry.flags ||
      method !== entry.method ||
      checksum !== entry.crc32 ||
      compressedSize !== entry.compressedSize ||
      uncompressedSize !== entry.uncompressedSize ||
      crc32(data) !== entry.crc32
    ) {
      throw new Error(`ZIP entry integrity check failed: ${entry.path}`);
    }
    result.set(entry.path, data);
  }
  return result;
}

export function assertSafeArchivePath(path: string): void {
  if (
    !path ||
    path.length > 240 ||
    path.startsWith("/") ||
    path.endsWith("/") ||
    path.includes("\\") ||
    path.includes(":") ||
    path.includes("\0") ||
    path.split("/").some((part) => !part || part === "." || part === "..")
  ) {
    throw new Error(`Unsafe archive path: ${path}`);
  }
}

function findEndOfCentralDirectory(view: DataView): number {
  const minimum = Math.max(0, view.byteLength - (22 + MAX_UINT16));
  for (let offset = view.byteLength - 22; offset >= minimum; offset--) {
    if (view.getUint32(offset, true) === END_OF_CENTRAL_DIRECTORY_SIGNATURE) {
      return offset;
    }
  }
  throw new Error("ZIP end-of-central-directory record is missing");
}

function requireRange(bytes: Uint8Array, offset: number, length: number): void {
  if (
    !Number.isSafeInteger(offset) ||
    !Number.isSafeInteger(length) ||
    offset < 0 ||
    length < 0 ||
    offset + length > bytes.byteLength
  ) {
    throw new Error("ZIP entry points outside the archive");
  }
}

function checkedUint32(value: number): number {
  if (!Number.isSafeInteger(value) || value < 0 || value > MAX_UINT32) {
    throw new Error("ZIP archive exceeds the non-ZIP64 size limit");
  }
  return value;
}

function copyBytes(value: Uint8Array): Uint8Array {
  const copy = new Uint8Array(value.byteLength);
  copy.set(value);
  return copy;
}

function concatBytes(parts: readonly Uint8Array[]): Uint8Array {
  const size = parts.reduce((total, part) => total + part.byteLength, 0);
  if (!Number.isSafeInteger(size) || size > MAX_UINT32) {
    throw new Error("ZIP archive exceeds the non-ZIP64 size limit");
  }
  const output = new Uint8Array(size);
  let offset = 0;
  for (const part of parts) {
    output.set(part, offset);
    offset += part.byteLength;
  }
  return output;
}

function crc32(value: Uint8Array): number {
  let crc = 0xffffffff;
  for (const byte of value) {
    crc ^= byte;
    for (let bit = 0; bit < 8; bit++) {
      crc = (crc >>> 1) ^ (0xedb88320 & -(crc & 1));
    }
  }
  return (crc ^ 0xffffffff) >>> 0;
}
