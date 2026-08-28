import {
  copyFileSync,
  existsSync,
  lstatSync,
  mkdirSync,
  mkdtempSync,
  realpathSync,
  readFileSync,
  readdirSync,
  rmSync,
  statSync,
} from "node:fs";
import { tmpdir } from "node:os";
import path from "node:path";
import { pathToFileURL } from "node:url";
import {
  assertCanonicalNode,
  assertExactReleaseArtifactInventory,
  createSourceArchiveFromGit,
  createTemporaryDirectory,
  filesAreByteIdentical,
  formatChecksumFile,
  formatReleaseError,
  getGitMetadata,
  getReleaseRecordPaths,
  listFiles,
  loadReleaseContext,
  parseArguments,
  promoteDirectory,
  readJson,
  resolveRepositoryPath,
  sha256File,
  verifyChecksumFile,
  verifyPreparedReleaseRecordLayout,
  writeJsonAtomic,
  writeTextAtomic,
} from "./release-common.mjs";
import {
  verifyCompletedReleaseRecord,
  verifyPreparedReleaseSemantics,
} from "./release-record-validation.mjs";
import {
  renderWindowsReportMarkdown,
  validateWindowsReport,
} from "./release-report.mjs";
import {
  getRequiredZoteroCanaryRoots,
  getStandardReleaseCanaryRoots,
  requireCredentialCanary,
  scanCredentialCanary,
} from "./credential-canary-scan.mjs";
import { validateXpi } from "./xpi-validation.mjs";
import {
  CANONICAL_RECEIPT_FILE,
  COMPATIBILITY_RECEIPT_FILE,
  renderReleaseNotes,
  validateCanonicalVerification,
  validateCompatibilityVerification,
} from "./release-candidate.mjs";

const PREPARED_HISTORY_FILE = "001-bundle-prepared.json";
const CANDIDATE_MANIFEST_FILE = "CANDIDATE-MANIFEST.json";
const CANDIDATE_MATERIALS = Object.freeze([
  "CHANGELOG.md",
  "LICENSE",
  "MODEL_CARD.md",
  "RELEASE_NOTES.md",
  "SOURCE_CODE.md",
  "THIRD_PARTY_NOTICES.md",
  "UPSTREAM.md",
]);

export function createReleaseBundle({ candidate } = {}) {
  assertCanonicalNode();
  const context = loadReleaseContext();
  assertReleaseEligible(context);
  const gitMetadata = getGitMetadata({ allowDirty: false });
  const candidateDirectory = resolveCandidateDirectory({ candidate, context });
  const candidateID = path.basename(candidateDirectory);
  const candidateManifest = readJson(
    path.join(candidateDirectory, CANDIDATE_MANIFEST_FILE),
  );
  assertEqual(candidateManifest.schemaVersion, 1, "candidate manifest schema");
  assertEqual(candidateManifest.candidateID, candidateID, "candidate ID");
  assertEqual(
    candidateManifest.candidateNumber,
    Number(candidateID.slice("candidate-".length)),
    "candidate number",
  );
  assertEqual(candidateManifest.version, context.version, "candidate version");
  assertEqual(
    candidateManifest.expectedTag,
    context.names.tag,
    "candidate expected tag",
  );
  assertEqual(
    candidateManifest.sourceCommit,
    gitMetadata.commit,
    "candidate source commit",
  );
  assertEqual(
    candidateManifest.sourceTree,
    gitMetadata.tree,
    "candidate source tree",
  );
  assertEqual(
    candidateManifest.sourceDateEpoch,
    gitMetadata.epochSeconds,
    "candidate source date epoch",
  );
  assertEqual(
    candidateManifest.nodeVersion,
    context.config.canonicalNodeVersion,
    "candidate Node version",
  );
  assertEqual(
    candidateManifest.credentialCanaryScan?.hits,
    0,
    "candidate canary hits",
  );
  assertEqual(
    candidateManifest.verificationMode,
    "clean-double-checkout",
    "candidate verification mode",
  );
  assertEqual(candidateManifest.cleanCheckouts, 2, "candidate clean checkouts");
  assertEqual(
    candidateManifest.dependencyInstalls,
    2,
    "candidate dependency installs",
  );
  assertEqual(
    candidateManifest.xpiFile,
    context.names.xpi,
    "candidate XPI filename",
  );
  assertEqual(
    candidateManifest.sourceArchive,
    context.names.source,
    "candidate source archive filename",
  );
  assertEqual(
    candidateManifest.reportFile,
    context.names.reportJson,
    "candidate report filename",
  );
  assertEqual(
    candidateManifest.compatibilityVerification?.file,
    COMPATIBILITY_RECEIPT_FILE,
    "compatibility receipt filename",
  );
  assertEqual(
    candidateManifest.compatibilityVerification?.nodeVersion,
    context.config.compatibilityNodeVersion,
    "compatibility receipt Node version",
  );
  verifyCandidateInventory({ candidateDirectory, context });

  const compatibilityReceiptFile = path.join(
    candidateDirectory,
    COMPATIBILITY_RECEIPT_FILE,
  );
  const compatibilityReceipt = validateCompatibilityVerification({
    context,
    gitMetadata,
    receipt: readJson(compatibilityReceiptFile),
  });
  assertEqual(
    candidateManifest.compatibilityVerification?.sha256,
    sha256File(compatibilityReceiptFile),
    "compatibility receipt hash",
  );
  assertEqual(
    candidateManifest.canonicalVerification?.file,
    CANONICAL_RECEIPT_FILE,
    "canonical receipt filename",
  );
  assertEqual(
    candidateManifest.canonicalVerification?.nodeVersion,
    context.config.canonicalNodeVersion,
    "canonical receipt Node version",
  );
  const canonicalReceiptFile = path.join(
    candidateDirectory,
    CANONICAL_RECEIPT_FILE,
  );
  const canonicalReceipt = validateCanonicalVerification({
    context,
    gitMetadata,
    receipt: readJson(canonicalReceiptFile),
  });
  assertEqual(
    candidateManifest.canonicalVerification?.sha256,
    sha256File(canonicalReceiptFile),
    "canonical receipt hash",
  );
  assertEqual(
    canonicalReceipt.xpiSha256,
    candidateManifest.xpiSha256,
    "canonical receipt candidate XPI hash",
  );
  assertEqual(
    canonicalReceipt.sourceArchiveSha256,
    candidateManifest.sourceArchiveSha256,
    "canonical receipt candidate source archive hash",
  );
  assertEqual(
    compatibilityReceipt.credentialCanaryScan.canaryID,
    canonicalReceipt.credentialCanaryScan.canaryID,
    "Node 22/24 canary ID",
  );
  assertEqual(
    candidateManifest.credentialCanaryScan?.canaryID,
    canonicalReceipt.credentialCanaryScan.canaryID,
    "candidate canary ID",
  );

  const candidateXpi = path.join(candidateDirectory, context.names.xpi);
  const xpi = validateXpi({
    context,
    expectedGitMetadata: gitMetadata,
    file: candidateXpi,
    requireCleanBuild: true,
  });
  assertEqual(xpi.xpiSha256, candidateManifest.xpiSha256, "candidate XPI hash");
  assertEqual(
    statSync(candidateXpi).size,
    candidateManifest.xpiSize,
    "candidate XPI size",
  );
  const candidateSource = path.join(candidateDirectory, context.names.source);
  assertEqual(
    statSync(candidateSource).size,
    candidateManifest.sourceArchiveSize,
    "candidate source archive size",
  );
  assertEqual(
    sha256File(candidateSource),
    candidateManifest.sourceArchiveSha256,
    "candidate source archive hash",
  );

  verifyCandidateMaterials({ candidateDirectory, candidateManifest });
  const candidateManifestSha256 = sha256File(
    path.join(candidateDirectory, CANDIDATE_MANIFEST_FILE),
  );

  const report = readJson(
    path.join(candidateDirectory, context.names.reportJson),
  );
  assertEqual(report.candidateID, candidateID, "Windows report candidate ID");
  validateWindowsReport(report, {
    canaryID: canonicalReceipt.credentialCanaryScan.canaryID,
    context,
    git: gitMetadata,
    xpiSha256: xpi.xpiSha256,
  });
  verifySourceArchiveReproducibility({
    candidateDirectory,
    context,
    gitMetadata,
  });
  const requiredZoteroRoots = getRequiredZoteroCanaryRoots();
  const preBundleCanaryScan = withRequiredZoteroRoots(
    withoutFindings(
      scanCredentialCanary({
        canary: requireCredentialCanary(),
        includeGitRefs: true,
        includeWorkspace: false,
        roots: [
          candidateDirectory,
          ...getStandardReleaseCanaryRoots(context.config.releaseRecordRoot),
          ...requiredZoteroRoots,
        ],
      }),
    ),
    requiredZoteroRoots,
  );
  assertEqual(
    preBundleCanaryScan.canaryID,
    canonicalReceipt.credentialCanaryScan.canaryID,
    "pre-bundle canary ID",
  );

  const record = getReleaseRecordPaths(context);
  if (existsSync(record.complete)) {
    verifyRecordCandidateBinding({
      candidateID,
      candidateManifestSha256,
      context,
      record,
    });
    verifyCompletedReleaseRecord(context, record);
    console.log(
      `Existing completed release record is valid: ${record.version}`,
    );
    return record.version;
  }
  if (existsSync(record.version)) {
    const prepared = verifyPreparedRecord({
      context,
      candidateID,
      candidateManifestSha256,
      gitMetadata,
      record,
      xpiSha256: xpi.xpiSha256,
    });
    verifyPreparedReleaseSemantics(context, record, prepared);
    assertEqual(
      prepared.credentialCanaryScan.canaryID,
      preBundleCanaryScan.canaryID,
      "existing prepared/current canary ID",
    );
    console.log(`Existing prepared release record is valid: ${record.version}`);
    return record.version;
  }

  mkdirSync(record.root, { recursive: true });
  const temporary = createTemporaryDirectory(record.root, "release-record");
  try {
    const temporaryArtifacts = path.join(
      temporary,
      context.config.artifactDirectoryName,
    );
    const temporaryHistory = path.join(
      temporary,
      context.config.historyDirectoryName,
    );
    mkdirSync(temporaryArtifacts, { recursive: true });
    mkdirSync(temporaryHistory, { recursive: true });
    const copied = [
      context.names.xpi,
      context.names.source,
      context.names.reportJson,
      CANDIDATE_MANIFEST_FILE,
      CANONICAL_RECEIPT_FILE,
      COMPATIBILITY_RECEIPT_FILE,
      "LICENSE",
      "UPSTREAM.md",
      "THIRD_PARTY_NOTICES.md",
      "SOURCE_CODE.md",
      "MODEL_CARD.md",
      "CHANGELOG.md",
      "RELEASE_NOTES.md",
    ];
    for (const file of copied) {
      copyFileSync(
        path.join(candidateDirectory, file),
        path.join(temporaryArtifacts, file),
      );
    }
    writeTextAtomic(
      path.join(temporaryArtifacts, context.names.reportMarkdown),
      renderWindowsReportMarkdown(report),
    );

    const artifactFiles = [...copied, context.names.reportMarkdown]
      .sort(compareNames)
      .map((file) => ({
        file,
        sha256: sha256File(path.join(temporaryArtifacts, file)),
        size: statSync(path.join(temporaryArtifacts, file)).size,
      }));
    writeJsonAtomic(path.join(temporaryArtifacts, "RELEASE-MANIFEST.json"), {
      schemaVersion: 1,
      version: context.version,
      expectedTag: context.names.tag,
      channel: context.spec.channel,
      versionSpec: context.specFile.replaceAll("\\", "/"),
      source: {
        commit: gitMetadata.commit,
        tree: gitMetadata.tree,
        sourceDateEpoch: gitMetadata.epochSeconds,
        archive: context.names.source,
        archiveSha256: sha256File(
          path.join(temporaryArtifacts, context.names.source),
        ),
      },
      candidate: {
        id: candidateID,
        manifestFile: CANDIDATE_MANIFEST_FILE,
        manifestSha256: candidateManifestSha256,
      },
      build: {
        canonicalNodeVersion: context.config.canonicalNodeVersion,
        compatibilityNodeVersion: context.config.compatibilityNodeVersion,
        candidateNodeVersion: candidateManifest.nodeVersion,
        deterministicXpi: true,
        xpiSha256: xpi.xpiSha256,
        compatibilityVerification: {
          file: COMPATIBILITY_RECEIPT_FILE,
          sha256: sha256File(
            path.join(temporaryArtifacts, COMPATIBILITY_RECEIPT_FILE),
          ),
          nodeVersion: compatibilityReceipt.nodeVersion,
          sourceCommit: compatibilityReceipt.sourceCommit,
        },
        canonicalVerification: {
          file: CANONICAL_RECEIPT_FILE,
          sha256: sha256File(
            path.join(temporaryArtifacts, CANONICAL_RECEIPT_FILE),
          ),
          nodeVersion: canonicalReceipt.nodeVersion,
          sourceCommit: canonicalReceipt.sourceCommit,
        },
      },
      distribution: {
        method: "manual-xpi",
        updatePolicy: context.config.updatePolicy,
        updateURL: context.config.updateURL,
      },
      credentialCanaryScan: preBundleCanaryScan,
      windowsReport: {
        file: context.names.reportJson,
        sha256: sha256File(
          path.join(temporaryArtifacts, context.names.reportJson),
        ),
        verdict: report.verdict,
      },
      artifacts: artifactFiles,
    });

    const checksummed = listFiles(temporaryArtifacts).filter(
      (file) => file !== "SHA256SUMS.txt",
    );
    writeTextAtomic(
      path.join(temporaryArtifacts, "SHA256SUMS.txt"),
      formatChecksumFile(checksummed, temporaryArtifacts),
    );
    verifyChecksumFile(temporaryArtifacts);
    const credentialCanaryScan = withRequiredZoteroRoots(
      withoutFindings(
        scanCredentialCanary({
          canary: requireCredentialCanary(),
          includeGitRefs: true,
          includeWorkspace: false,
          roots: [
            temporaryArtifacts,
            ...getStandardReleaseCanaryRoots(context.config.releaseRecordRoot),
            ...requiredZoteroRoots,
          ],
        }),
      ),
      requiredZoteroRoots,
    );
    assertEqual(
      credentialCanaryScan.canaryID,
      preBundleCanaryScan.canaryID,
      "prepared-record canary ID",
    );
    writeJsonAtomic(path.join(temporaryHistory, PREPARED_HISTORY_FILE), {
      schemaVersion: 1,
      sequence: 1,
      event: "bundle-prepared",
      version: context.version,
      expectedTag: context.names.tag,
      sourceCommit: gitMetadata.commit,
      sourceTree: gitMetadata.tree,
      recordedAt: report.completedAt,
      releaseManifestSha256: sha256File(
        path.join(temporaryArtifacts, "RELEASE-MANIFEST.json"),
      ),
      checksumFileSha256: sha256File(
        path.join(temporaryArtifacts, "SHA256SUMS.txt"),
      ),
      xpiSha256: xpi.xpiSha256,
      candidateID,
      candidateManifestFile: CANDIDATE_MANIFEST_FILE,
      candidateManifestSha256,
      credentialCanaryScan,
    });
    promoteDirectory(temporary, record.version);
  } catch (error) {
    rmSync(temporary, { force: true, recursive: true });
    throw error;
  }
  const prepared = verifyPreparedRecord({
    context,
    candidateID,
    candidateManifestSha256,
    gitMetadata,
    record,
    xpiSha256: xpi.xpiSha256,
  });
  verifyPreparedReleaseSemantics(context, record, prepared);
  assertEqual(
    prepared.credentialCanaryScan.canaryID,
    preBundleCanaryScan.canaryID,
    "prepared/current canary ID",
  );
  console.log(
    `Prepared release record ${record.version}; run release:tag to create the local tag and terminal completion record`,
  );
  return record.version;
}

function findLatestCandidate(context) {
  const root = path.join(
    resolveRepositoryPath(context.config.candidateDirectory),
    context.version,
  );
  if (!existsSync(root)) {
    throw new Error(
      `No candidate records exist for ${context.version}: ${root}`,
    );
  }
  const candidates = readdirSync(root, { withFileTypes: true })
    .filter(
      (entry) =>
        entry.isDirectory() && /^candidate-[1-9]\d*$/u.test(entry.name),
    )
    .map((entry) => ({
      name: entry.name,
      number: Number(entry.name.slice("candidate-".length)),
    }))
    .sort((left, right) => right.number - left.number);
  if (candidates.length === 0) {
    throw new Error(
      `No candidate-N records exist for ${context.version}: ${root}`,
    );
  }
  return path.join(root, candidates[0].name);
}

function verifyCandidateInventory({ candidateDirectory, context }) {
  const expected = [
    ...CANDIDATE_MATERIALS,
    CANDIDATE_MANIFEST_FILE,
    CANONICAL_RECEIPT_FILE,
    COMPATIBILITY_RECEIPT_FILE,
    context.names.reportJson,
    context.names.source,
    context.names.xpi,
  ].sort(compareNames);
  const actual = listFiles(candidateDirectory);
  if (JSON.stringify(actual) !== JSON.stringify(expected)) {
    throw new Error(
      `Candidate directory file inventory differs from its required immutable inputs: ${candidateDirectory}`,
    );
  }
  for (const file of expected) {
    if (!lstatSync(path.join(candidateDirectory, file)).isFile()) {
      throw new Error(`Candidate entry is not a regular file: ${file}`);
    }
  }
}

function assertReleaseEligible(context) {
  if (context.spec.releaseEligible !== true) {
    throw new Error(
      `${context.version} is not marked releaseEligible in ${context.specFile}`,
    );
  }
}

export function resolveCandidateDirectory({ candidate, context }) {
  const candidateRoot = path.join(
    resolveRepositoryPath(context.config.candidateDirectory),
    context.version,
  );
  const selected = resolveRepositoryPath(
    candidate ?? findLatestCandidate(context),
  );
  const candidateID = path.basename(selected);
  if (
    !/^candidate-[1-9]\d*$/u.test(candidateID) ||
    path.dirname(selected) !== path.resolve(candidateRoot)
  ) {
    throw new Error(
      `Release candidate must be a direct candidate-N directory under ${candidateRoot}: ${selected}`,
    );
  }
  if (!existsSync(selected) || !lstatSync(selected).isDirectory()) {
    throw new Error(`Release candidate does not exist: ${selected}`);
  }
  const realRoot = realpathSync.native(candidateRoot);
  const realSelected = realpathSync.native(selected);
  if (
    path.dirname(realSelected) !== realRoot ||
    path.basename(realSelected) !== candidateID
  ) {
    throw new Error(
      `Release candidate resolves outside the configured version directory: ${selected}`,
    );
  }
  return selected;
}

export function verifyCandidateMaterials({
  candidateDirectory,
  candidateManifest,
  context = loadReleaseContext(),
}) {
  if (!Array.isArray(candidateManifest.materials)) {
    throw new Error("Candidate manifest has no material inventory");
  }
  const expected = [...CANDIDATE_MATERIALS].sort(compareNames);
  const actual = candidateManifest.materials
    .map((entry) => entry?.file)
    .sort(compareNames);
  if (JSON.stringify(actual) !== JSON.stringify(expected)) {
    throw new Error(
      `Candidate material inventory must be exactly ${expected.join(", ")}`,
    );
  }
  for (const entry of candidateManifest.materials) {
    const file = path.join(candidateDirectory, entry.file);
    if (!lstatSync(file).isFile()) {
      throw new Error(
        `Candidate material is not a regular file: ${entry.file}`,
      );
    }
    assertEqual(statSync(file).size, entry.size, `${entry.file} size`);
    assertEqual(sha256File(file), entry.sha256, `${entry.file} hash`);
    if (entry.file === "RELEASE_NOTES.md") {
      assertEqual(
        readFileSync(file, "utf8"),
        renderReleaseNotes(context.version),
        "release notes derived from CHANGELOG.md",
      );
      continue;
    }
    const source =
      entry.file === "MODEL_CARD.md"
        ? resolveRepositoryPath("docs/MODEL_CARD.md")
        : resolveRepositoryPath(entry.file);
    if (!filesAreByteIdentical(file, source)) {
      throw new Error(
        `Candidate material ${entry.file} differs from the release commit`,
      );
    }
  }
}

function verifyPreparedRecord({
  candidateID,
  candidateManifestSha256,
  context,
  gitMetadata,
  record,
  xpiSha256,
}) {
  verifyPreparedReleaseRecordLayout(context, record);
  assertExactReleaseArtifactInventory(context, record.artifacts);
  verifyChecksumFile(record.artifacts);
  verifyRecordCandidateBinding({
    candidateID,
    candidateManifestSha256,
    context,
    record,
  });
  const prepared = readJson(path.join(record.history, PREPARED_HISTORY_FILE));
  assertEqual(prepared.schemaVersion, 1, "prepared history schema");
  assertEqual(prepared.event, "bundle-prepared", "prepared history event");
  assertEqual(prepared.version, context.version, "prepared history version");
  assertEqual(
    prepared.sourceCommit,
    gitMetadata.commit,
    "prepared history commit",
  );
  assertEqual(prepared.sourceTree, gitMetadata.tree, "prepared history tree");
  assertEqual(prepared.xpiSha256, xpiSha256, "prepared history XPI hash");
  assertEqual(prepared.candidateID, candidateID, "prepared candidate ID");
  assertEqual(
    prepared.candidateManifestFile,
    CANDIDATE_MANIFEST_FILE,
    "prepared candidate manifest filename",
  );
  assertEqual(
    prepared.candidateManifestSha256,
    candidateManifestSha256,
    "prepared candidate manifest hash",
  );
  assertEqual(prepared.credentialCanaryScan?.hits, 0, "prepared canary hits");
  assertEqual(
    prepared.credentialCanaryScan?.status,
    "passed",
    "prepared canary status",
  );
  assertEqual(
    prepared.credentialCanaryScan?.requiredZoteroRootsScanned,
    2,
    "prepared Zotero roots scanned",
  );
  if (!/^[a-f0-9]{64}$/u.test(prepared.credentialCanaryScan?.canaryID ?? "")) {
    throw new Error("Prepared record has an invalid credential canary ID");
  }
  assertEqual(
    sha256File(path.join(record.artifacts, "RELEASE-MANIFEST.json")),
    prepared.releaseManifestSha256,
    "prepared release manifest hash",
  );
  assertEqual(
    sha256File(path.join(record.artifacts, "SHA256SUMS.txt")),
    prepared.checksumFileSha256,
    "prepared checksum-file hash",
  );
  const releaseManifest = readJson(
    path.join(record.artifacts, "RELEASE-MANIFEST.json"),
  );
  assertEqual(
    releaseManifest.credentialCanaryScan?.canaryID,
    prepared.credentialCanaryScan.canaryID,
    "prepared/release-manifest canary ID",
  );
  return prepared;
}

function verifyRecordCandidateBinding({
  candidateID,
  candidateManifestSha256,
  context,
  record,
}) {
  const releaseManifest = readJson(
    path.join(record.artifacts, "RELEASE-MANIFEST.json"),
  );
  assertEqual(
    releaseManifest.candidate?.id,
    candidateID,
    "release candidate ID",
  );
  assertEqual(
    releaseManifest.candidate?.manifestFile,
    CANDIDATE_MANIFEST_FILE,
    "release candidate manifest filename",
  );
  assertEqual(
    releaseManifest.candidate?.manifestSha256,
    candidateManifestSha256,
    "release candidate manifest hash",
  );
  assertEqual(
    sha256File(path.join(record.artifacts, CANDIDATE_MANIFEST_FILE)),
    candidateManifestSha256,
    "recorded candidate manifest hash",
  );
  assertEqual(
    releaseManifest.version,
    context.version,
    "release manifest version",
  );
}

function verifySourceArchiveReproducibility({
  candidateDirectory,
  context,
  gitMetadata,
}) {
  const temporary = mkdtempSync(
    path.join(tmpdir(), "formula-forge-source-archive-"),
  );
  try {
    const rebuilt = path.join(temporary, context.names.source);
    createSourceArchiveFromGit({
      context,
      outputFile: rebuilt,
      ref: gitMetadata.commit,
    });
    const candidate = path.join(candidateDirectory, context.names.source);
    if (
      sha256File(rebuilt) !== sha256File(candidate) ||
      !filesAreByteIdentical(rebuilt, candidate)
    ) {
      throw new Error(
        "Source Git archive is not reproducible from the release commit",
      );
    }
  } finally {
    rmSync(temporary, { force: true, recursive: true });
  }
}

function withoutFindings(result) {
  return Object.fromEntries(
    Object.entries(result).filter(([key]) => key !== "findings"),
  );
}

function withRequiredZoteroRoots(result, roots) {
  return { ...result, requiredZoteroRootsScanned: roots.length };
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
    createReleaseBundle({ candidate: values.get("--candidate") });
  } catch (error) {
    console.error(formatReleaseError(error));
    process.exitCode = 1;
  }
}
