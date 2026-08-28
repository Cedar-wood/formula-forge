import { existsSync, realpathSync } from "node:fs";
import path from "node:path";
import { pathToFileURL } from "node:url";
import {
  assertCanonicalNode,
  compareDirectories,
  copyDirectoryAtomic,
  formatReleaseError,
  getReleaseRecordPaths,
  loadReleaseContext,
  parseArguments,
  readJson,
  rebuildReleaseIndex,
  resolveRepositoryPath,
  sha256File,
} from "./release-common.mjs";
import { verifyCompletedReleaseRecord } from "./release-record-validation.mjs";
import {
  requireCredentialCanary,
  scanCredentialCanary,
} from "./credential-canary-scan.mjs";

export function backupRelease({ destination } = {}) {
  assertCanonicalNode();
  if (typeof destination !== "string" || destination.trim().length === 0) {
    throw new Error(
      "release:backup requires an explicit --destination outside the release record root",
    );
  }
  const context = loadReleaseContext();
  const source = getReleaseRecordPaths(context);
  const canary = requireCredentialCanary();
  const verifyRestoredRepository = (repositoryRoot) => {
    const scan = scanCredentialCanary({
      canary,
      includeAllGitObjects: true,
      includeGitRefs: true,
      includeWorkspace: false,
      repositoryRoot,
    });
    if (scan.hits !== 0) {
      throw new Error(
        "Restored release Git bundle contains credential canary data",
      );
    }
  };
  verifyCompletedReleaseRecord(context, source, {
    verifyRestoredRepository,
  });
  verifyCandidateBinding(context, source);
  const backupRoot = path.join(
    resolveRepositoryPath(destination),
    context.config.artifactStem,
  );
  assertReleaseBackupPathsAreDisjoint(source.root, backupRoot);
  const targetVersion = path.join(backupRoot, context.version);
  assertReleaseBackupPathsAreDisjoint(source.version, targetVersion);
  const result = copyDirectoryAtomic(source.version, targetVersion);
  const target = {
    artifacts: path.join(targetVersion, context.config.artifactDirectoryName),
    complete: path.join(targetVersion, context.config.recordCompleteFile),
    history: path.join(targetVersion, context.config.historyDirectoryName),
    index: path.join(backupRoot, context.config.indexFile),
    root: backupRoot,
    version: targetVersion,
  };
  verifyCompletedReleaseRecord(context, target, {
    verifyRestoredRepository,
  });
  verifyCandidateBinding(context, target);
  if (!compareDirectories(source.version, targetVersion)) {
    throw new Error(`Backup differs from release record: ${targetVersion}`);
  }
  scanCredentialCanary({
    canary,
    includeGitRefs: false,
    includeWorkspace: false,
    roots: [source.version, targetVersion],
  });
  rebuildReleaseIndex(context, backupRoot);
  console.log(
    `${result.existing ? "Existing identical" : "Created"} completed-record backup ${targetVersion}`,
  );
  return targetVersion;
}

export function assertReleaseBackupPathsAreDisjoint(source, target) {
  const resolvedSource = resolvePhysicalPath(source);
  const resolvedTarget = resolvePhysicalPath(target);
  if (
    isSameOrWithin(resolvedSource, resolvedTarget) ||
    isSameOrWithin(resolvedTarget, resolvedSource)
  ) {
    throw new Error(
      `Backup source and destination must not overlap: ${resolvedSource} <-> ${resolvedTarget}`,
    );
  }
}

function verifyCandidateBinding(context, record) {
  const complete = readJson(record.complete);
  const releaseManifest = readJson(
    path.join(record.artifacts, "RELEASE-MANIFEST.json"),
  );
  const candidate = releaseManifest.candidate;
  if (
    !/^candidate-[1-9][0-9]*$/u.test(candidate?.id ?? "") ||
    candidate?.manifestFile !== "CANDIDATE-MANIFEST.json" ||
    !/^[a-f0-9]{64}$/u.test(candidate?.manifestSha256 ?? "")
  ) {
    throw new Error("Release record has an invalid candidate binding");
  }
  const candidateManifestFile = path.join(
    record.artifacts,
    candidate.manifestFile,
  );
  const candidateManifest = readJson(candidateManifestFile);
  assertEqual(candidateManifest.candidateID, candidate.id, "candidate ID");
  assertEqual(candidateManifest.version, context.version, "candidate version");
  assertEqual(
    sha256File(candidateManifestFile),
    candidate.manifestSha256,
    "candidate manifest hash",
  );
  assertEqual(complete.candidateID, candidate.id, "completion candidate ID");
  assertEqual(
    complete.candidateManifestSha256,
    candidate.manifestSha256,
    "completion candidate manifest hash",
  );
}

function resolvePhysicalPath(value) {
  let existing = path.resolve(value);
  const missing = [];
  while (!existsSync(existing)) {
    const parent = path.dirname(existing);
    if (parent === existing) break;
    missing.unshift(path.basename(existing));
    existing = parent;
  }
  const physical = existsSync(existing)
    ? realpathSync.native(existing)
    : existing;
  return path.resolve(physical, ...missing);
}

function isSameOrWithin(parent, candidate) {
  const relative = path.relative(parent, candidate);
  return (
    relative === "" ||
    (!relative.startsWith(`..${path.sep}`) &&
      relative !== ".." &&
      !path.isAbsolute(relative))
  );
}

function assertEqual(actual, expected, label) {
  if (actual !== expected) {
    throw new Error(
      `${label} must be ${JSON.stringify(expected)}, got ${JSON.stringify(actual)}`,
    );
  }
}

const isDirectRun =
  process.argv[1] && import.meta.url === pathToFileURL(process.argv[1]).href;
if (isDirectRun) {
  const { values } = parseArguments(process.argv.slice(2));
  try {
    backupRelease({ destination: values.get("--destination") });
  } catch (error) {
    console.error(formatReleaseError(error));
    process.exitCode = 1;
  }
}
