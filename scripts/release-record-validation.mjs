import { mkdtempSync, readFileSync, rmSync, statSync } from "node:fs";
import { tmpdir } from "node:os";
import path from "node:path";
import { pathToFileURL } from "node:url";
import {
  assertCanonicalNode,
  createSourceArchiveFromGit,
  filesAreByteIdentical,
  formatReleaseError,
  getExpectedReleaseArtifactFiles,
  getReleaseRecordPaths,
  git,
  loadReleaseContext,
  parseArguments,
  readJson,
  sha256File,
  verifyCompletedReleaseRecordStructure,
} from "./release-common.mjs";
import {
  requireCredentialCanary,
  scanCredentialCanary,
} from "./credential-canary-scan.mjs";
import {
  CANONICAL_RECEIPT_FILE,
  COMPATIBILITY_RECEIPT_FILE,
  validateCanonicalVerification,
  validateCompatibilityVerification,
} from "./release-candidate.mjs";
import {
  renderWindowsReportMarkdown,
  validateWindowsReport,
} from "./release-report.mjs";
import { validateXpi } from "./xpi-validation.mjs";

const CANDIDATE_MANIFEST_FILE = "CANDIDATE-MANIFEST.json";
const RELEASE_MANIFEST_FILE = "RELEASE-MANIFEST.json";
const CHECKSUM_FILE = "SHA256SUMS.txt";
const CANDIDATE_MATERIALS = Object.freeze([
  "CHANGELOG.md",
  "LICENSE",
  "MODEL_CARD.md",
  "RELEASE_NOTES.md",
  "SOURCE_CODE.md",
  "THIRD_PARTY_NOTICES.md",
  "UPSTREAM.md",
]);
const CANARY_REPRESENTATIONS = Object.freeze([
  "base64",
  "base64-unpadded",
  "base64url",
  "base64url-unpadded",
  "json-escaped-utf8",
  "raw-utf8",
  "utf16be",
  "utf16le",
]);

export function verifyCompletedReleaseRecord(
  context = loadReleaseContext(),
  paths = getReleaseRecordPaths(context),
  options = {},
) {
  const complete = verifyCompletedReleaseRecordStructure(
    context,
    paths,
    options,
  );
  verifyCompletedReleaseSemantics({ complete, context, paths });
  return complete;
}

export function verifyPreparedReleaseSemantics(
  context,
  paths,
  prepared = readJson(path.join(paths.history, "001-bundle-prepared.json")),
) {
  const anchor = {
    candidateID: prepared.candidateID,
    credentialCanaryScan: prepared.credentialCanaryScan,
    expectedTag: prepared.expectedTag,
    sourceCommit: prepared.sourceCommit,
    sourceTree: prepared.sourceTree,
  };
  const result = verifyCompletedReleaseSemantics({
    complete: anchor,
    context,
    paths,
    sourceRef: prepared.sourceCommit,
  });
  assertEqual(
    sha256File(path.join(paths.artifacts, CANDIDATE_MANIFEST_FILE)),
    prepared.candidateManifestSha256,
    "prepared candidate manifest hash",
  );
  assertEqual(
    sha256File(path.join(paths.artifacts, RELEASE_MANIFEST_FILE)),
    prepared.releaseManifestSha256,
    "prepared release manifest hash",
  );
  assertEqual(
    sha256File(path.join(paths.artifacts, CHECKSUM_FILE)),
    prepared.checksumFileSha256,
    "prepared checksum hash",
  );
  assertEqual(result.xpi.xpiSha256, prepared.xpiSha256, "prepared XPI hash");
  return result;
}

export function verifyCompletedReleaseSemantics({
  complete,
  context,
  paths,
  sourceRef = complete.expectedTag,
}) {
  const epochSeconds = Number(
    git(["show", "-s", "--format=%ct", complete.sourceCommit]),
  );
  if (!Number.isSafeInteger(epochSeconds) || epochSeconds < 0) {
    throw new Error("Completed release source commit has an invalid epoch");
  }
  assertEqual(
    git(["rev-parse", `${complete.sourceCommit}^{tree}`]),
    complete.sourceTree,
    "completed release source tree",
  );
  const gitMetadata = {
    commit: complete.sourceCommit,
    dirty: false,
    epochSeconds,
    tree: complete.sourceTree,
  };

  const candidateFile = path.join(paths.artifacts, CANDIDATE_MANIFEST_FILE);
  const candidate = readJson(candidateFile);
  const compatibilityFile = path.join(
    paths.artifacts,
    COMPATIBILITY_RECEIPT_FILE,
  );
  const canonicalFile = path.join(paths.artifacts, CANONICAL_RECEIPT_FILE);
  const compatibility = validateCompatibilityVerification({
    context,
    gitMetadata,
    receipt: readJson(compatibilityFile),
  });
  const canonical = validateCanonicalVerification({
    context,
    gitMetadata,
    receipt: readJson(canonicalFile),
  });
  const xpiFile = path.join(paths.artifacts, context.names.xpi);
  const xpi = validateXpi({
    context,
    expectedGitMetadata: gitMetadata,
    file: xpiFile,
    requireCleanBuild: true,
  });
  const sourceFile = path.join(paths.artifacts, context.names.source);

  validateCandidateManifest({
    candidate,
    canonical,
    canonicalFile,
    compatibility,
    compatibilityFile,
    complete,
    context,
    epochSeconds,
    paths,
    sourceFile,
    xpi,
    xpiFile,
  });

  const reportFile = path.join(paths.artifacts, context.names.reportJson);
  const report = readJson(reportFile);
  validateWindowsReport(report, {
    canaryID: complete.credentialCanaryScan.canaryID,
    context,
    git: gitMetadata,
    xpiSha256: xpi.xpiSha256,
  });
  assertEqual(
    report.candidateID,
    complete.candidateID,
    "completed Windows report candidate",
  );
  assertEqual(
    readFileSync(
      path.join(paths.artifacts, context.names.reportMarkdown),
      "utf8",
    ),
    renderWindowsReportMarkdown(report),
    "rendered Windows report Markdown",
  );

  const releaseManifest = readJson(
    path.join(paths.artifacts, RELEASE_MANIFEST_FILE),
  );
  validateReleaseManifest({
    candidate,
    canonical,
    canonicalFile,
    compatibility,
    compatibilityFile,
    complete,
    context,
    epochSeconds,
    paths,
    releaseManifest,
    report,
    reportFile,
    sourceFile,
    xpi,
  });
  verifySourceArchive({
    context,
    ref: sourceRef,
    released: sourceFile,
  });
  return { candidate, releaseManifest, report, xpi };
}

function validateCandidateManifest({
  candidate,
  canonical,
  canonicalFile,
  compatibility,
  compatibilityFile,
  complete,
  context,
  epochSeconds,
  paths,
  sourceFile,
  xpi,
  xpiFile,
}) {
  assertExactKeys(
    candidate,
    [
      "schemaVersion",
      "candidateNumber",
      "candidateID",
      "version",
      "expectedTag",
      "sourceCommit",
      "sourceTree",
      "sourceDateEpoch",
      "nodeVersion",
      "xpiFile",
      "xpiSize",
      "xpiSha256",
      "sourceArchive",
      "sourceArchiveSize",
      "sourceArchiveSha256",
      "reportFile",
      "compatibilityVerification",
      "canonicalVerification",
      "materials",
      "credentialCanaryScan",
      "verificationMode",
      "cleanCheckouts",
      "dependencyInstalls",
    ],
    "candidate manifest",
  );
  const candidateNumber = Number(
    String(complete.candidateID).slice("candidate-".length),
  );
  for (const [actual, expected, label] of [
    [candidate.schemaVersion, 1, "candidate schema"],
    [candidate.candidateNumber, candidateNumber, "candidate number"],
    [candidate.candidateID, complete.candidateID, "candidate ID"],
    [candidate.version, context.version, "candidate version"],
    [candidate.expectedTag, context.names.tag, "candidate tag"],
    [candidate.sourceCommit, complete.sourceCommit, "candidate commit"],
    [candidate.sourceTree, complete.sourceTree, "candidate tree"],
    [candidate.sourceDateEpoch, epochSeconds, "candidate source epoch"],
    [
      candidate.nodeVersion,
      context.config.canonicalNodeVersion,
      "candidate Node",
    ],
    [candidate.xpiFile, context.names.xpi, "candidate XPI filename"],
    [candidate.xpiSize, statSync(xpiFile).size, "candidate XPI size"],
    [candidate.xpiSha256, xpi.xpiSha256, "candidate XPI hash"],
    [
      candidate.sourceArchive,
      context.names.source,
      "candidate source filename",
    ],
    [
      candidate.sourceArchiveSize,
      statSync(sourceFile).size,
      "candidate source size",
    ],
    [
      candidate.sourceArchiveSha256,
      sha256File(sourceFile),
      "candidate source hash",
    ],
    [
      candidate.reportFile,
      context.names.reportJson,
      "candidate report filename",
    ],
    [
      candidate.verificationMode,
      "clean-double-checkout",
      "candidate verification mode",
    ],
    [candidate.cleanCheckouts, 2, "candidate clean checkouts"],
    [candidate.dependencyInstalls, 2, "candidate dependency installs"],
  ]) {
    assertEqual(actual, expected, label);
  }
  validateReceiptBinding({
    binding: candidate.compatibilityVerification,
    expectedFile: COMPATIBILITY_RECEIPT_FILE,
    expectedNode: context.config.compatibilityNodeVersion,
    file: compatibilityFile,
    label: "candidate compatibility receipt",
  });
  validateReceiptBinding({
    binding: candidate.canonicalVerification,
    expectedFile: CANONICAL_RECEIPT_FILE,
    expectedNode: context.config.canonicalNodeVersion,
    file: canonicalFile,
    label: "candidate canonical receipt",
  });
  assertEqual(canonical.xpiSha256, xpi.xpiSha256, "canonical XPI hash");
  assertEqual(canonical.xpiSize, statSync(xpiFile).size, "canonical XPI size");
  assertEqual(
    canonical.sourceArchiveSha256,
    sha256File(sourceFile),
    "canonical source hash",
  );
  assertEqual(
    compatibility.credentialCanaryScan.canaryID,
    canonical.credentialCanaryScan.canaryID,
    "verification receipt canary ID",
  );
  validateCanarySummary(candidate.credentialCanaryScan, {
    canaryID: canonical.credentialCanaryScan.canaryID,
    label: "candidate canary",
    requiredRoots: false,
  });
  validateCandidateMaterials({ candidate, context, paths });
}

function validateReceiptBinding({
  binding,
  expectedFile,
  expectedNode,
  file,
  label,
}) {
  assertExactKeys(binding, ["file", "nodeVersion", "sha256"], label);
  assertEqual(binding.file, expectedFile, `${label} filename`);
  assertEqual(binding.nodeVersion, expectedNode, `${label} Node version`);
  assertEqual(binding.sha256, sha256File(file), `${label} hash`);
}

function validateCandidateMaterials({ candidate, context, paths }) {
  if (!Array.isArray(candidate.materials)) {
    throw new Error("Candidate material inventory must be an array");
  }
  assertEqual(
    JSON.stringify(candidate.materials.map(({ file }) => file)),
    JSON.stringify(CANDIDATE_MATERIALS),
    "candidate material inventory",
  );
  for (const material of candidate.materials) {
    assertExactKeys(material, ["file", "sha256", "size"], "candidate material");
    const artifact = path.join(paths.artifacts, material.file);
    assertEqual(material.sha256, sha256File(artifact), `${material.file} hash`);
    assertEqual(
      material.size,
      statSync(artifact).size,
      `${material.file} size`,
    );
  }
  assertEqual(
    readFileSync(path.join(paths.artifacts, "RELEASE_NOTES.md"), "utf8"),
    renderReleaseNotesFromChangelog(
      readFileSync(path.join(paths.artifacts, "CHANGELOG.md"), "utf8"),
      context.version,
    ),
    "candidate release notes",
  );
}

function validateReleaseManifest({
  candidate,
  canonical,
  canonicalFile,
  compatibility,
  compatibilityFile,
  complete,
  context,
  epochSeconds,
  paths,
  releaseManifest,
  report,
  reportFile,
  sourceFile,
  xpi,
}) {
  assertExactKeys(
    releaseManifest,
    [
      "schemaVersion",
      "version",
      "expectedTag",
      "channel",
      "versionSpec",
      "source",
      "candidate",
      "build",
      "distribution",
      "credentialCanaryScan",
      "windowsReport",
      "artifacts",
    ],
    "release manifest",
  );
  for (const [actual, expected, label] of [
    [releaseManifest.schemaVersion, 1, "release manifest schema"],
    [releaseManifest.version, context.version, "release manifest version"],
    [releaseManifest.expectedTag, context.names.tag, "release manifest tag"],
    [releaseManifest.channel, context.spec.channel, "release manifest channel"],
    [
      releaseManifest.versionSpec,
      context.specFile.replaceAll("\\", "/"),
      "release manifest version spec",
    ],
  ]) {
    assertEqual(actual, expected, label);
  }
  assertDeepEqual(
    releaseManifest.source,
    {
      commit: complete.sourceCommit,
      tree: complete.sourceTree,
      sourceDateEpoch: epochSeconds,
      archive: context.names.source,
      archiveSha256: sha256File(sourceFile),
    },
    "release manifest source",
  );
  assertDeepEqual(
    releaseManifest.candidate,
    {
      id: complete.candidateID,
      manifestFile: CANDIDATE_MANIFEST_FILE,
      manifestSha256: sha256File(
        path.join(paths.artifacts, CANDIDATE_MANIFEST_FILE),
      ),
    },
    "release manifest candidate",
  );
  assertDeepEqual(
    releaseManifest.build,
    {
      canonicalNodeVersion: context.config.canonicalNodeVersion,
      compatibilityNodeVersion: context.config.compatibilityNodeVersion,
      candidateNodeVersion: candidate.nodeVersion,
      deterministicXpi: true,
      xpiSha256: xpi.xpiSha256,
      compatibilityVerification: {
        file: COMPATIBILITY_RECEIPT_FILE,
        sha256: sha256File(compatibilityFile),
        nodeVersion: compatibility.nodeVersion,
        sourceCommit: compatibility.sourceCommit,
      },
      canonicalVerification: {
        file: CANONICAL_RECEIPT_FILE,
        sha256: sha256File(canonicalFile),
        nodeVersion: canonical.nodeVersion,
        sourceCommit: canonical.sourceCommit,
      },
    },
    "release manifest build",
  );
  assertDeepEqual(
    releaseManifest.distribution,
    {
      method: "manual-xpi",
      updatePolicy: context.config.updatePolicy,
      updateURL: context.config.updateURL,
    },
    "release manifest distribution",
  );
  validateCanarySummary(releaseManifest.credentialCanaryScan, {
    canaryID: complete.credentialCanaryScan.canaryID,
    label: "release manifest canary",
    requiredRoots: true,
  });
  assertDeepEqual(
    releaseManifest.windowsReport,
    {
      file: context.names.reportJson,
      sha256: sha256File(reportFile),
      verdict: report.verdict,
    },
    "release manifest Windows report",
  );

  const excluded = new Set([RELEASE_MANIFEST_FILE, CHECKSUM_FILE]);
  const artifactFiles = getExpectedReleaseArtifactFiles(context).filter(
    (file) => !excluded.has(file),
  );
  const expectedArtifacts = artifactFiles.map((file) => ({
    file,
    sha256: sha256File(path.join(paths.artifacts, file)),
    size: statSync(path.join(paths.artifacts, file)).size,
  }));
  assertDeepEqual(
    releaseManifest.artifacts,
    expectedArtifacts,
    "release manifest artifact inventory",
  );
}

function validateCanarySummary(summary, { canaryID, label, requiredRoots }) {
  const keys = [
    "schemaVersion",
    "canaryID",
    "status",
    "hits",
    "representations",
    "gitBlobsScanned",
    "filesScanned",
    "emptyRuntimeLocksSkipped",
    "archivesScanned",
    "archiveEntriesScanned",
    "rootsScanned",
    "bytesScanned",
    ...(requiredRoots ? ["requiredZoteroRootsScanned"] : []),
  ];
  assertExactKeys(summary, keys, label);
  assertEqual(summary.schemaVersion, 1, `${label} schema`);
  assertEqual(summary.canaryID, canaryID, `${label} ID`);
  assertEqual(summary.status, "passed", `${label} status`);
  assertEqual(summary.hits, 0, `${label} hits`);
  assertEqual(
    JSON.stringify(summary.representations),
    JSON.stringify(CANARY_REPRESENTATIONS),
    `${label} representations`,
  );
  for (const field of [
    "gitBlobsScanned",
    "filesScanned",
    "emptyRuntimeLocksSkipped",
    "archivesScanned",
    "archiveEntriesScanned",
    "rootsScanned",
    "bytesScanned",
  ]) {
    if (!Number.isSafeInteger(summary[field]) || summary[field] < 0) {
      throw new Error(`${label} ${field} must be a non-negative integer`);
    }
  }
  if (requiredRoots) {
    assertEqual(summary.requiredZoteroRootsScanned, 2, `${label} Zotero roots`);
  }
}

function verifySourceArchive({ context, ref, released }) {
  const temporary = mkdtempSync(
    path.join(tmpdir(), "formula-forge-completed-source-"),
  );
  try {
    const rebuilt = path.join(temporary, context.names.source);
    createSourceArchiveFromGit({
      context,
      outputFile: rebuilt,
      ref,
    });
    if (
      sha256File(rebuilt) !== sha256File(released) ||
      !filesAreByteIdentical(rebuilt, released)
    ) {
      throw new Error(
        "Completed source archive is not reproducible from its tag",
      );
    }
  } finally {
    rmSync(temporary, { force: true, recursive: true });
  }
}

function renderReleaseNotesFromChangelog(changelog, version) {
  const lines = changelog.replaceAll("\r\n", "\n").split("\n");
  const heading = `## ${version}`;
  const start = lines.findIndex((line) => line.trim() === heading);
  if (start < 0) throw new Error(`Candidate CHANGELOG is missing ${heading}`);
  const next = lines.findIndex(
    (line, index) => index > start && /^##\s+/u.test(line),
  );
  const body = lines
    .slice(start + 1, next < 0 ? undefined : next)
    .join("\n")
    .trim();
  if (!body) throw new Error(`Candidate ${heading} has no release notes`);
  return [
    `# Formula Forge ${version}`,
    "",
    "Windows/Zotero 10 test preview. Manual XPI installation only.",
    "",
    body,
    "",
  ].join("\n");
}

function assertExactKeys(value, expected, label) {
  if (!value || typeof value !== "object" || Array.isArray(value)) {
    throw new Error(`${label} must be an object`);
  }
  const actual = Object.keys(value).sort(compareNames);
  const sortedExpected = [...expected].sort(compareNames);
  if (JSON.stringify(actual) !== JSON.stringify(sortedExpected)) {
    throw new Error(`${label} has unexpected or missing fields`);
  }
}

function assertDeepEqual(actual, expected, label) {
  if (JSON.stringify(actual) !== JSON.stringify(expected)) {
    throw new Error(`${label} differs from its canonical value`);
  }
}

function assertEqual(actual, expected, label) {
  if (actual !== expected) {
    throw new Error(
      `${label} must be ${JSON.stringify(expected)}, got ${JSON.stringify(actual)}`,
    );
  }
}

function compareNames(left, right) {
  return left < right ? -1 : left > right ? 1 : 0;
}

const isDirectRun =
  process.argv[1] && import.meta.url === pathToFileURL(process.argv[1]).href;
if (isDirectRun) {
  const { values } = parseArguments(process.argv.slice(2));
  try {
    assertCanonicalNode();
    const context = loadReleaseContext();
    const versionDirectory = values.get("--record-version-dir");
    if (!versionDirectory) {
      throw new Error(
        "Completed-record verification requires --record-version-dir",
      );
    }
    const resolvedVersion = path.resolve(versionDirectory);
    const root = path.dirname(resolvedVersion);
    const paths = {
      artifacts: path.join(
        resolvedVersion,
        context.config.artifactDirectoryName,
      ),
      complete: path.join(resolvedVersion, context.config.recordCompleteFile),
      history: path.join(resolvedVersion, context.config.historyDirectoryName),
      index: path.join(root, context.config.indexFile),
      root,
      version: resolvedVersion,
    };
    const canary = requireCredentialCanary();
    const complete = verifyCompletedReleaseRecord(context, paths, {
      verifyRestoredRepository(repositoryRoot) {
        const scan = scanCredentialCanary({
          canary,
          includeAllGitObjects: true,
          includeGitRefs: true,
          includeWorkspace: false,
          repositoryRoot,
        });
        assertEqual(scan.hits, 0, "restored historical bundle canary hits");
      },
    });
    console.log(
      `Completed release record verified with tagged validator: ${complete.version}`,
    );
  } catch (error) {
    console.error(formatReleaseError(error));
    process.exitCode = 1;
  }
}
