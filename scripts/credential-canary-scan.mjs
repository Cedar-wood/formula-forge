import { spawnSync } from "node:child_process";
import { createHash } from "node:crypto";
import {
  existsSync,
  lstatSync,
  readFileSync,
  readdirSync,
  readlinkSync,
  realpathSync,
  statSync,
} from "node:fs";
import path from "node:path";
import { pathToFileURL } from "node:url";
import { readZipEntriesFromBytes } from "./deterministic-zip.mjs";
import {
  REPOSITORY_ROOT,
  formatReleaseError,
  parseArguments,
  resolveRepositoryPath,
  writeJsonAtomic,
} from "./release-common.mjs";

const CANARY_ENVIRONMENT_VARIABLE = "FORMULA_FORGE_CREDENTIAL_CANARY";
const ROOTS_ENVIRONMENT_VARIABLE = "FORMULA_FORGE_CANARY_SCAN_ROOTS";
const ZOTERO_PROFILE_ROOT_ENVIRONMENT_VARIABLE =
  "FORMULA_FORGE_ZOTERO_PROFILE_ROOT";
const ZOTERO_DATA_ROOT_ENVIRONMENT_VARIABLE = "FORMULA_FORGE_ZOTERO_DATA_ROOT";
const ARCHIVE_EXTENSIONS = new Set([".xpi", ".zfig", ".zip"]);
const MAX_ARCHIVE_DEPTH = 4;
const MAX_ARCHIVE_ENTRIES = 100_000;
const MAX_ARCHIVE_ENTRY_BYTES = 512 * 1024 * 1024;
const MAX_ARCHIVE_EXPANDED_BYTES = 2 * 1024 * 1024 * 1024;
const EMPTY_RUNTIME_LOCK_FILES = new Set([".parentlock", "parent.lock"]);

export function requireCredentialCanary() {
  const canary = process.env[CANARY_ENVIRONMENT_VARIABLE];
  if (typeof canary !== "string" || Buffer.byteLength(canary, "utf8") < 16) {
    throw new Error(
      `${CANARY_ENVIRONMENT_VARIABLE} must contain the 16-byte-or-longer test credential; the value is never logged`,
    );
  }
  return canary;
}

export function getConfiguredCanaryRoots() {
  const configured = process.env[ROOTS_ENVIRONMENT_VARIABLE];
  if (!configured) return [];
  return configured
    .split(path.delimiter)
    .map((entry) => entry.trim())
    .filter(Boolean)
    .map((entry) => path.resolve(entry));
}

export function getRequiredZoteroCanaryRoots() {
  const entries = [
    ["Zotero profile", ZOTERO_PROFILE_ROOT_ENVIRONMENT_VARIABLE],
    ["Zotero data", ZOTERO_DATA_ROOT_ENVIRONMENT_VARIABLE],
  ].map(([label, variable]) => {
    const configured = process.env[variable];
    if (!configured) {
      throw new Error(
        `${variable} must identify the real ${label} root for a formal release scan`,
      );
    }
    const resolved = path.resolve(configured);
    let directory = false;
    try {
      directory = existsSync(resolved) && statSync(resolved).isDirectory();
    } catch {
      throw new Error(`${variable} cannot be inspected as a directory`);
    }
    if (!directory) {
      throw new Error(`${variable} is not an existing directory`);
    }
    try {
      return realpathSync.native(resolved);
    } catch {
      throw new Error(`${variable} cannot be resolved as a directory`);
    }
  });
  if (entries[0].toLowerCase() === entries[1].toLowerCase()) {
    throw new Error(
      "The formal Zotero profile and data scan roots must be distinct directories",
    );
  }
  return entries;
}

export function getStandardReleaseCanaryRoots(releaseRecordRoot) {
  return [
    resolveRepositoryPath("build"),
    resolveRepositoryPath("builds"),
    resolveRepositoryPath("prefs"),
    resolveRepositoryPath("prefs.js"),
    resolveRepositoryPath("logs"),
    resolveRepositoryPath("results"),
    resolveRepositoryPath("cases"),
    resolveRepositoryPath("diagnostics"),
    ...(releaseRecordRoot ? [resolveRepositoryPath(releaseRecordRoot)] : []),
    ...getConfiguredCanaryRoots(),
  ];
}

export function scanCredentialCanary({
  canary,
  failOnHit = true,
  includeAllGitObjects = false,
  includeGitHead,
  includeGitRefs = true,
  includeWorkspace = true,
  repositoryRoot = REPOSITORY_ROOT,
  roots = [],
} = {}) {
  if (typeof canary !== "string" || Buffer.byteLength(canary, "utf8") < 16) {
    throw new Error("Credential canary must be at least 16 UTF-8 bytes");
  }
  const state = {
    archiveEntriesScanned: 0,
    archiveExpandedBytes: 0,
    archivesScanned: 0,
    bytesScanned: 0,
    filesScanned: 0,
    emptyRuntimeLocksSkipped: 0,
    findings: [],
    gitBlobsScanned: 0,
    patterns: createCanaryPatterns(canary),
    repositoryRoot: path.resolve(repositoryRoot),
    rootsScanned: 0,
    seenFiles: new Set(),
    seenDirectories: new Set(),
  };

  try {
    const scanGit = includeGitHead ?? includeGitRefs;
    if (includeAllGitObjects && !scanGit) {
      throw new Error(
        "All-object Git scanning requires Git-ref scanning to be enabled",
      );
    }
    if (scanGit) scanGitBlobs(state, { includeAllGitObjects });
    if (includeWorkspace) scanWorkspace(state);
    for (const root of uniqueExistingRoots(roots)) {
      state.rootsScanned += 1;
      scanPath(root, `root:${path.basename(root) || "root"}`, state);
    }

    const summary = {
      schemaVersion: 1,
      canaryID: createCanaryID(canary),
      status: state.findings.length === 0 ? "passed" : "failed",
      hits: state.findings.length,
      representations: state.patterns
        .flatMap(({ names }) => names)
        .sort(compareNames),
      gitBlobsScanned: state.gitBlobsScanned,
      filesScanned: state.filesScanned,
      emptyRuntimeLocksSkipped: state.emptyRuntimeLocksSkipped,
      archivesScanned: state.archivesScanned,
      archiveEntriesScanned: state.archiveEntriesScanned,
      rootsScanned: state.rootsScanned,
      bytesScanned: state.bytesScanned,
    };
    if (failOnHit && state.findings.length > 0) {
      const evidence = state.findings
        .slice(0, 50)
        .map(
          ({ label, names, offset }) =>
            `- ${label} at byte ${offset} (${names.join(", ")})`,
        )
        .join("\n");
      const omitted = Math.max(0, state.findings.length - 50);
      throw new Error(
        `Credential canary scan found ${state.findings.length} hit(s); the canary value is redacted:\n${evidence}${
          omitted ? `\n- ${omitted} additional hit(s) omitted` : ""
        }`,
      );
    }
    return { ...summary, findings: state.findings };
  } catch (error) {
    const message = error instanceof Error ? error.message : String(error);
    throw new Error(redactCanaryFromLabel(message, state.patterns));
  }
}

export function createCanaryID(canary) {
  if (typeof canary !== "string" || Buffer.byteLength(canary, "utf8") < 16) {
    throw new Error("Credential canary must be at least 16 UTF-8 bytes");
  }
  return createHash("sha256")
    .update("formula-forge-credential-canary-v1\u0000", "utf8")
    .update(canary, "utf8")
    .digest("hex");
}

function createCanaryPatterns(canary) {
  const raw = Buffer.from(canary, "utf8");
  const base64 = raw.toString("base64");
  const base64Url = base64.replaceAll("+", "-").replaceAll("/", "_");
  const candidates = [
    ["raw-utf8", raw],
    [
      "json-escaped-utf8",
      Buffer.from(JSON.stringify(canary).slice(1, -1), "utf8"),
    ],
    ["base64", Buffer.from(base64, "ascii")],
    ["base64-unpadded", Buffer.from(base64.replace(/=+$/u, ""), "ascii")],
    ["base64url", Buffer.from(base64Url, "ascii")],
    ["base64url-unpadded", Buffer.from(base64Url.replace(/=+$/u, ""), "ascii")],
    ["utf16le", Buffer.from(canary, "utf16le")],
    ["utf16be", swapUtf16ByteOrder(Buffer.from(canary, "utf16le"))],
  ];
  const byBytes = new Map();
  for (const [name, bytes] of candidates) {
    if (bytes.length === 0) continue;
    const key = bytes.toString("hex");
    const existing = byBytes.get(key);
    if (existing) {
      existing.names.push(name);
    } else {
      byBytes.set(key, { bytes, names: [name] });
    }
  }
  return [...byBytes.values()];
}

function swapUtf16ByteOrder(bytes) {
  const swapped = Buffer.from(bytes);
  for (let index = 0; index + 1 < swapped.length; index += 2) {
    const first = swapped[index];
    swapped[index] = swapped[index + 1];
    swapped[index + 1] = first;
  }
  return swapped;
}

function scanGitBlobs(state, { includeAllGitObjects }) {
  const reachable = runGit(
    ["rev-list", "--objects", "--all"],
    undefined,
    state.repositoryRoot,
  )
    .toString("utf8")
    .split(/\r?\n/u)
    .filter(Boolean)
    .map((record) => {
      const match = /^([a-f0-9]{40})(?: (.*))?$/u.exec(record);
      if (!match)
        throw new Error("git rev-list returned an invalid object record");
      return { oid: match[1], path: match[2] ?? "<historical>" };
    });
  const byOid = new Map();
  for (const record of reachable) {
    if (!byOid.has(record.oid)) byOid.set(record.oid, record);
  }
  if (includeAllGitObjects) {
    const allObjects = runGit(
      [
        "cat-file",
        "--batch-all-objects",
        "--batch-check=%(objectname) %(objecttype)",
      ],
      undefined,
      state.repositoryRoot,
    )
      .toString("ascii")
      .split(/\r?\n/u)
      .filter(Boolean)
      .map((line) => {
        const match = /^([a-f0-9]{40}) ([a-z]+)$/u.exec(line);
        if (!match) {
          throw new Error("git cat-file returned an invalid all-object record");
        }
        return { oid: match[1], type: match[2] };
      });
    if (new Set(allObjects.map(({ oid }) => oid)).size !== allObjects.length) {
      throw new Error("git cat-file returned duplicate all-object records");
    }
    const records = allObjects
      .filter(({ type }) => type === "blob")
      .map(({ oid }) => ({
        oid,
        path: byOid.get(oid)?.path ?? "<unreachable>",
      }));
    scanGitBlobRecords(records, state, "all-objects");
    return;
  }
  if (byOid.size === 0) return;
  const objectRecords = [...byOid.values()];
  const checked = runGit(
    ["cat-file", "--batch-check=%(objectname) %(objecttype)"],
    Buffer.from(`${objectRecords.map(({ oid }) => oid).join("\n")}\n`, "ascii"),
    state.repositoryRoot,
  )
    .toString("ascii")
    .split(/\r?\n/u)
    .filter(Boolean);
  if (checked.length !== objectRecords.length) {
    throw new Error("git cat-file returned an incomplete object-type batch");
  }
  const records = objectRecords.filter((record, index) => {
    const match = /^([a-f0-9]{40}) ([a-z]+)$/u.exec(checked[index]);
    if (!match || match[1] !== record.oid) {
      throw new Error("git cat-file returned an unexpected object-type record");
    }
    return match[2] === "blob";
  });
  if (records.length === 0) return;
  scanGitBlobRecords(records, state, "all-refs");
}

function scanGitBlobRecords(records, state, scope) {
  if (records.length === 0) return;
  const output = runGit(
    ["cat-file", "--batch"],
    Buffer.from(`${records.map(({ oid }) => oid).join("\n")}\n`, "ascii"),
    state.repositoryRoot,
  );
  let cursor = 0;
  for (const record of records) {
    const lineEnd = output.indexOf(0x0a, cursor);
    if (lineEnd < 0)
      throw new Error("git cat-file returned a truncated batch header");
    const header = output.subarray(cursor, lineEnd).toString("ascii");
    const match = /^([a-f0-9]{40}) blob (\d+)$/u.exec(header);
    if (!match || match[1] !== record.oid) {
      throw new Error("git cat-file returned an unexpected blob record");
    }
    const size = Number(match[2]);
    const start = lineEnd + 1;
    const end = start + size;
    if (
      !Number.isSafeInteger(size) ||
      end >= output.length ||
      output[end] !== 0x0a
    ) {
      throw new Error("git cat-file returned truncated blob content");
    }
    state.gitBlobsScanned += 1;
    scanBytes(
      output.subarray(start, end),
      `git:${scope}:${record.path}#${record.oid.slice(0, 12)}`,
      state,
      0,
    );
    cursor = end + 1;
  }
}

function scanWorkspace(state) {
  const files = runGit(
    ["ls-files", "-z", "--cached", "--others", "--exclude-standard"],
    undefined,
    state.repositoryRoot,
  )
    .toString("utf8")
    .split("\0")
    .filter(Boolean);
  for (const relative of files) {
    const absolute = path.resolve(state.repositoryRoot, relative);
    if (!isWithin(state.repositoryRoot, absolute) || !existsSync(absolute))
      continue;
    scanPath(absolute, `workspace:${relative.replaceAll("\\", "/")}`, state);
  }
}

function uniqueExistingRoots(roots) {
  const unique = new Map();
  for (const value of roots) {
    if (!value) continue;
    const absolute = path.resolve(value);
    if (!existsSync(absolute)) continue;
    let identity;
    try {
      identity = realpathSync.native(absolute).toLowerCase();
    } catch {
      identity = absolute.toLowerCase();
    }
    if (!unique.has(identity)) {
      unique.set(identity, realpathSync.native(absolute));
    }
  }
  return [...unique.values()].sort(compareNames);
}

function scanPath(target, label, state) {
  let metadata;
  try {
    metadata = lstatSync(target);
  } catch (error) {
    if (error?.code === "ENOENT") return;
    throw error;
  }
  if (metadata.isSymbolicLink()) {
    const resolved = realpathSync.native(target);
    scanBytes(
      Buffer.from(readlinkSync(target), "utf8"),
      `${label} (symlink)`,
      state,
      0,
    );
    const resolvedMetadata = statSync(resolved);
    if (!resolvedMetadata.isDirectory() && !resolvedMetadata.isFile()) {
      throw new Error(
        `Credential canary scan refuses link target ${redactCanaryFromLabel(label, state.patterns)}`,
      );
    }
    scanPath(resolved, `${label} (link-target)`, state);
    return;
  }
  if (metadata.isDirectory()) {
    const identity = realpathSync.native(target).toLowerCase();
    if (state.seenDirectories.has(identity)) return;
    state.seenDirectories.add(identity);
    for (const entry of readdirSync(target, { withFileTypes: true }).sort(
      (left, right) => compareNames(left.name, right.name),
    )) {
      scanPath(path.join(target, entry.name), `${label}/${entry.name}`, state);
    }
    return;
  }
  if (!metadata.isFile()) return;
  let identity;
  try {
    identity = realpathSync.native(target).toLowerCase();
  } catch {
    identity = path.resolve(target).toLowerCase();
  }
  if (state.seenFiles.has(identity)) return;
  state.seenFiles.add(identity);
  let bytes;
  try {
    bytes = readFileSync(target);
  } catch (error) {
    if (canSkipEmptyRuntimeLock(error, target, metadata.size)) {
      state.emptyRuntimeLocksSkipped += 1;
      return;
    }
    throw error;
  }
  state.filesScanned += 1;
  scanBytes(bytes, label, state, 0);
}

export function canSkipEmptyRuntimeLock(error, target, size) {
  return (
    Number(size) === 0 &&
    EMPTY_RUNTIME_LOCK_FILES.has(path.basename(target).toLowerCase()) &&
    new Set(["EACCES", "EBUSY", "EPERM"]).has(error?.code)
  );
}

function scanBytes(bytes, label, state, archiveDepth) {
  const displayLabel = redactCanaryFromLabel(label, state.patterns);
  state.bytesScanned += bytes.length;
  for (const { bytes: pattern, names } of state.patterns) {
    let cursor = 0;
    while (cursor <= bytes.length - pattern.length) {
      const offset = bytes.indexOf(pattern, cursor);
      if (offset < 0) break;
      state.findings.push({
        label: displayLabel,
        names: [...names],
        offset,
      });
      cursor = offset + 1;
    }
  }
  if (!looksLikeArchive(bytes, label)) return;
  if (archiveDepth >= MAX_ARCHIVE_DEPTH) {
    throw new Error(
      `Credential canary scan exceeded archive depth at ${displayLabel}`,
    );
  }
  let entries;
  try {
    entries = readZipEntriesFromBytes(bytes, displayLabel, {
      allowDirectoryEntries: true,
    });
  } catch (error) {
    const detail = error instanceof Error ? error.message : String(error);
    throw new Error(
      `Credential canary scan could not parse ${displayLabel}: ${detail}`,
    );
  }
  if (entries.length > MAX_ARCHIVE_ENTRIES) {
    throw new Error(
      `Credential canary scan refuses ${entries.length} entries in ${displayLabel}`,
    );
  }
  state.archivesScanned += 1;
  for (const entry of entries) {
    if (entry.isDirectory) continue;
    if (entry.data.length > MAX_ARCHIVE_ENTRY_BYTES) {
      throw new Error(
        `Credential canary scan refuses oversized entry ${displayLabel}!/${redactCanaryFromLabel(entry.name, state.patterns)}`,
      );
    }
    state.archiveExpandedBytes += entry.data.length;
    if (state.archiveExpandedBytes > MAX_ARCHIVE_EXPANDED_BYTES) {
      throw new Error(
        "Credential canary scan exceeded the expanded archive byte limit",
      );
    }
    state.archiveEntriesScanned += 1;
    scanBytes(
      entry.data,
      `${displayLabel}!/${entry.name}`,
      state,
      archiveDepth + 1,
    );
  }
}

function redactCanaryFromLabel(label, patterns) {
  let redacted = label;
  for (const { bytes } of patterns) {
    const value = bytes.toString("utf8");
    if (value && !value.includes("\u0000")) {
      redacted = redacted.replaceAll(value, "[REDACTED-CANARY]");
    }
  }
  return redacted;
}

function looksLikeArchive(bytes, label) {
  if (bytes.length < 4) return false;
  const leaf = label.slice(label.lastIndexOf("!/") + 2);
  const extension = path.extname(leaf.split("#", 1)[0]).toLowerCase();
  return (
    ARCHIVE_EXTENSIONS.has(extension) ||
    (bytes[0] === 0x50 &&
      bytes[1] === 0x4b &&
      ((bytes[2] === 0x03 && bytes[3] === 0x04) ||
        (bytes[2] === 0x05 && bytes[3] === 0x06)))
  );
}

function runGit(arguments_, input, repositoryRoot = REPOSITORY_ROOT) {
  const result = spawnSync("git", arguments_, {
    cwd: repositoryRoot,
    encoding: null,
    env: {
      ...process.env,
      GIT_CONFIG_COUNT: "1",
      GIT_CONFIG_KEY_0: "safe.directory",
      GIT_CONFIG_VALUE_0: repositoryRoot,
    },
    input,
    maxBuffer: 1024 * 1024 * 1024,
  });
  if (result.error) throw result.error;
  if (result.status !== 0) {
    throw new Error(
      `git ${arguments_.join(" ")} failed with status ${result.status}: ${String(
        result.stderr ?? "",
      ).trim()}`,
    );
  }
  return Buffer.from(result.stdout ?? []);
}

function isWithin(parent, child) {
  const relative = path.relative(path.resolve(parent), path.resolve(child));
  return (
    relative === "" ||
    (!relative.startsWith("..") && !path.isAbsolute(relative))
  );
}

function compareNames(left, right) {
  return left < right ? -1 : left > right ? 1 : 0;
}

const isDirectRun =
  process.argv[1] && import.meta.url === pathToFileURL(process.argv[1]).href;
if (isDirectRun) {
  const { flags, values } = parseArguments(process.argv.slice(2));
  try {
    const roots = [
      ...getConfiguredCanaryRoots(),
      ...(values.has("--root") ? [path.resolve(values.get("--root"))] : []),
    ];
    const result = scanCredentialCanary({
      canary: requireCredentialCanary(),
      includeGitRefs:
        !flags.has("--no-git-refs") && !flags.has("--no-git-head"),
      includeWorkspace: !flags.has("--no-workspace"),
      roots,
    });
    if (values.has("--report")) {
      writeJsonAtomic(resolveRepositoryPath(values.get("--report")), result);
    }
    console.log(
      `Credential canary scan passed (${result.filesScanned} files, ${result.gitBlobsScanned} Git blobs, ${result.archivesScanned} archives, 0 hits)`,
    );
  } catch (error) {
    console.error(formatReleaseError(error));
    process.exitCode = 1;
  }
}
