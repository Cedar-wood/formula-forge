import {
  copyFileSync,
  mkdirSync,
  readFileSync,
  readdirSync,
  rmSync,
  statSync,
} from "node:fs";
import path from "node:path";
import { pathToFileURL } from "node:url";
import {
  assertCanonicalNode,
  createSourceArchiveFromGit,
  createTemporaryDirectory,
  formatReleaseError,
  getGitMetadata,
  loadReleaseContext,
  promoteDirectory,
  readJson,
  renderTokens,
  resolveRepositoryPath,
  sha256File,
  writeJsonAtomic,
  writeTextAtomic,
} from "./release-common.mjs";
import {
  CANONICAL_VERIFICATION_FILE,
  CANONICAL_COMMANDS,
  COMPATIBILITY_COMMANDS,
  COMPATIBILITY_VERIFICATION_FILE,
  verifyRelease,
} from "./release-verify.mjs";
import {
  requireCredentialCanary,
  scanCredentialCanary,
} from "./credential-canary-scan.mjs";

const CANDIDATE_MATERIALS = Object.freeze([
  "CHANGELOG.md",
  "LICENSE",
  "MODEL_CARD.md",
  "RELEASE_NOTES.md",
  "SOURCE_CODE.md",
  "THIRD_PARTY_NOTICES.md",
  "UPSTREAM.md",
]);
export const COMPATIBILITY_RECEIPT_FILE = "NODE22-VERIFICATION.json";
export const CANONICAL_RECEIPT_FILE = "NODE24-VERIFICATION.json";

export async function createReleaseCandidate() {
  assertCanonicalNode();
  const context = loadReleaseContext();
  if (context.spec.releaseEligible !== true) {
    throw new Error(
      `${context.version} is not marked releaseEligible in ${context.specFile}`,
    );
  }
  const gitMetadata = getGitMetadata({ allowDirty: false });
  const compatibilityVerification = validateCompatibilityVerification({
    context,
    gitMetadata,
    receipt: readJson(COMPATIBILITY_VERIFICATION_FILE),
  });
  const verification = await verifyRelease({ allowDirty: false });
  if (
    verification.verificationMode !== "clean-double-checkout" ||
    verification.cleanCheckouts !== 2 ||
    verification.dependencyInstalls !== 2 ||
    verification.credentialCanaryScan?.status !== "passed" ||
    verification.credentialCanaryScan?.hits !== 0 ||
    verification.credentialCanaryScan?.requiredZoteroRootsScanned !== 2
  ) {
    throw new Error(
      "Release candidate requires clean double-checkout and real Zotero canary gates",
    );
  }
  const canonicalVerification = validateCanonicalVerification({
    context,
    gitMetadata,
    receipt: readJson(CANONICAL_VERIFICATION_FILE),
  });
  assertEqual(
    canonicalVerification.xpiSha256,
    verification.xpiSha256,
    "canonical receipt XPI hash",
  );
  assertEqual(
    canonicalVerification.sourceArchiveSha256,
    verification.sourceArchiveSha256,
    "canonical receipt source archive hash",
  );
  assertEqual(
    compatibilityVerification.credentialCanaryScan.canaryID,
    canonicalVerification.credentialCanaryScan.canaryID,
    "Node 22/24 credential canary ID",
  );
  const stagingRoot = path.join(
    resolveRepositoryPath(context.config.candidateDirectory),
    context.version,
  );
  mkdirSync(stagingRoot, { recursive: true });
  const candidateNumber = nextCandidateNumber(stagingRoot);
  const candidateName = `candidate-${candidateNumber}`;
  const temporary = createTemporaryDirectory(stagingRoot, "candidate");
  const target = path.join(stagingRoot, candidateName);
  let promoted;
  try {
    const xpi = path.join(temporary, context.names.xpi);
    copyFileSync(resolveRepositoryPath(context.config.buildXpi), xpi);
    const source = path.join(temporary, context.names.source);
    createSourceArchiveFromGit({
      context,
      outputFile: source,
      ref: gitMetadata.commit,
    });
    if (sha256File(source) !== verification.sourceArchiveSha256) {
      throw new Error(
        "Candidate source archive differs from the clean-checkout verification archive",
      );
    }
    copyFileSync(
      resolveRepositoryPath(COMPATIBILITY_VERIFICATION_FILE),
      path.join(temporary, COMPATIBILITY_RECEIPT_FILE),
    );
    copyFileSync(
      resolveRepositoryPath(CANONICAL_VERIFICATION_FILE),
      path.join(temporary, CANONICAL_RECEIPT_FILE),
    );

    for (const file of [
      "LICENSE",
      "UPSTREAM.md",
      "THIRD_PARTY_NOTICES.md",
      "SOURCE_CODE.md",
      "CHANGELOG.md",
    ]) {
      copyFileSync(resolveRepositoryPath(file), path.join(temporary, file));
    }
    copyFileSync(
      resolveRepositoryPath("docs/MODEL_CARD.md"),
      path.join(temporary, "MODEL_CARD.md"),
    );
    writeTextAtomic(
      path.join(temporary, "RELEASE_NOTES.md"),
      renderReleaseNotes(context.version),
    );

    const report = renderTokens(
      readJson(context.config.windowsReportTemplate),
      {
        CANDIDATE_ID: candidateName,
        CREATED_AT: new Date(gitMetadata.epochSeconds * 1000).toISOString(),
        SOURCE_COMMIT: gitMetadata.commit,
        SOURCE_TREE: gitMetadata.tree,
        TAG: context.names.tag,
        VERSION: context.version,
        XPI_FILE: context.names.xpi,
        XPI_SHA256: verification.xpiSha256,
        CREDENTIAL_CANARY_ID:
          canonicalVerification.credentialCanaryScan.canaryID,
      },
    );
    writeJsonAtomic(path.join(temporary, context.names.reportJson), report);
    const credentialCanaryScan = withoutFindings(
      scanCredentialCanary({
        canary: requireCredentialCanary(),
        includeGitRefs: false,
        includeWorkspace: false,
        roots: [temporary],
      }),
    );
    assertEqual(
      credentialCanaryScan.canaryID,
      canonicalVerification.credentialCanaryScan.canaryID,
      "candidate credential canary ID",
    );
    const materials = CANDIDATE_MATERIALS.map((file) => ({
      file,
      sha256: sha256File(path.join(temporary, file)),
      size: statSync(path.join(temporary, file)).size,
    }));
    writeJsonAtomic(path.join(temporary, "CANDIDATE-MANIFEST.json"), {
      schemaVersion: 1,
      candidateNumber,
      candidateID: candidateName,
      version: context.version,
      expectedTag: context.names.tag,
      sourceCommit: gitMetadata.commit,
      sourceTree: gitMetadata.tree,
      sourceDateEpoch: gitMetadata.epochSeconds,
      nodeVersion: process.versions.node,
      xpiFile: context.names.xpi,
      xpiSize: statSync(xpi).size,
      xpiSha256: sha256File(xpi),
      sourceArchive: context.names.source,
      sourceArchiveSize: statSync(source).size,
      sourceArchiveSha256: sha256File(source),
      reportFile: context.names.reportJson,
      compatibilityVerification: {
        file: COMPATIBILITY_RECEIPT_FILE,
        nodeVersion: compatibilityVerification.nodeVersion,
        sha256: sha256File(path.join(temporary, COMPATIBILITY_RECEIPT_FILE)),
      },
      canonicalVerification: {
        file: CANONICAL_RECEIPT_FILE,
        nodeVersion: canonicalVerification.nodeVersion,
        sha256: sha256File(path.join(temporary, CANONICAL_RECEIPT_FILE)),
      },
      materials,
      credentialCanaryScan,
      verificationMode: verification.verificationMode,
      cleanCheckouts: verification.cleanCheckouts,
      dependencyInstalls: verification.dependencyInstalls,
    });
    promoted = promoteDirectory(temporary, target);
  } catch (error) {
    rmSync(temporary, { force: true, recursive: true });
    throw error;
  }
  console.log(
    `${promoted.existing ? "Existing identical" : "Created"} release candidate ${target}`,
  );
  return target;
}

export function validateCanonicalVerification({
  context,
  gitMetadata,
  receipt,
}) {
  assertEqual(receipt?.schemaVersion, 1, "canonical receipt schema");
  assertEqual(receipt.version, context.version, "canonical receipt version");
  assertEqual(receipt.expectedTag, context.names.tag, "canonical receipt tag");
  assertEqual(
    receipt.sourceCommit,
    gitMetadata.commit,
    "canonical receipt commit",
  );
  assertEqual(receipt.sourceTree, gitMetadata.tree, "canonical receipt tree");
  assertEqual(
    receipt.sourceDateEpoch,
    gitMetadata.epochSeconds,
    "canonical receipt source epoch",
  );
  assertEqual(receipt.dirty, false, "canonical receipt dirty flag");
  assertEqual(
    receipt.nodeVersion,
    context.config.canonicalNodeVersion,
    "canonical receipt Node version",
  );
  assertEqual(
    receipt.canonicalNodeVersion,
    context.config.canonicalNodeVersion,
    "configured canonical Node version",
  );
  assertEqual(
    receipt.verificationMode,
    "clean-double-checkout",
    "canonical receipt mode",
  );
  assertEqual(receipt.cleanCheckouts, 2, "canonical clean checkouts");
  assertEqual(receipt.dependencyInstalls, 2, "canonical installs");
  assertEqual(receipt.deterministicBuilds, 2, "canonical deterministic builds");
  assertEqual(
    receipt.actualXpiValidation,
    "passed",
    "canonical XPI validation",
  );
  if (JSON.stringify(receipt.commands) !== JSON.stringify(CANONICAL_COMMANDS)) {
    throw new Error("Canonical receipt command inventory is not exact");
  }
  assertEqual(
    receipt.credentialCanaryScan?.status,
    "passed",
    "canonical canary status",
  );
  assertEqual(receipt.credentialCanaryScan?.hits, 0, "canonical canary hits");
  assertEqual(
    receipt.credentialCanaryScan?.requiredZoteroRootsScanned,
    2,
    "canonical Zotero roots scanned",
  );
  for (const [label, hash] of [
    ["canonical XPI", receipt.xpiSha256],
    ["canonical source archive", receipt.sourceArchiveSha256],
    ["canonical canary ID", receipt.credentialCanaryScan?.canaryID],
  ]) {
    if (!/^[a-f0-9]{64}$/u.test(hash ?? "")) {
      throw new Error(`${label} hash is invalid`);
    }
  }
  return receipt;
}

export function validateCompatibilityVerification({
  context,
  gitMetadata,
  receipt,
}) {
  assertEqual(receipt?.schemaVersion, 1, "compatibility receipt schema");
  assertEqual(
    receipt.version,
    context.version,
    "compatibility receipt version",
  );
  assertEqual(
    receipt.expectedTag,
    context.names.tag,
    "compatibility receipt tag",
  );
  assertEqual(
    receipt.sourceCommit,
    gitMetadata.commit,
    "compatibility receipt commit",
  );
  assertEqual(
    receipt.sourceTree,
    gitMetadata.tree,
    "compatibility receipt tree",
  );
  assertEqual(
    receipt.sourceDateEpoch,
    gitMetadata.epochSeconds,
    "compatibility receipt source epoch",
  );
  assertEqual(receipt.dirty, false, "compatibility receipt dirty flag");
  assertEqual(
    receipt.nodeVersion,
    context.config.compatibilityNodeVersion,
    "compatibility receipt Node version",
  );
  assertEqual(
    receipt.compatibilityNodeVersion,
    context.config.compatibilityNodeVersion,
    "configured compatibility Node version",
  );
  assertEqual(
    receipt.verificationMode,
    "clean-compatibility-checkout",
    "compatibility receipt mode",
  );
  assertEqual(receipt.cleanCheckouts, 1, "compatibility clean checkouts");
  assertEqual(receipt.dependencyInstalls, 1, "compatibility installs");
  if (
    JSON.stringify(receipt.commands) !== JSON.stringify(COMPATIBILITY_COMMANDS)
  ) {
    throw new Error("Compatibility receipt command inventory is not exact");
  }
  assertEqual(
    receipt.actualXpiValidation,
    "passed",
    "compatibility XPI validation",
  );
  assertEqual(
    receipt.credentialCanaryScan?.status,
    "passed",
    "compatibility canary status",
  );
  assertEqual(
    receipt.credentialCanaryScan?.hits,
    0,
    "compatibility canary hits",
  );
  assertEqual(
    receipt.credentialCanaryScan?.requiredZoteroRootsScanned,
    2,
    "compatibility Zotero roots scanned",
  );
  if (!/^[a-f0-9]{64}$/u.test(receipt.credentialCanaryScan?.canaryID ?? "")) {
    throw new Error("Compatibility receipt has an invalid canary ID");
  }
  if (!/^[a-f0-9]{64}$/u.test(receipt.xpiSha256 ?? "")) {
    throw new Error("Compatibility receipt has an invalid XPI hash");
  }
  if (!Number.isSafeInteger(receipt.xpiSize) || receipt.xpiSize <= 0) {
    throw new Error("Compatibility receipt has an invalid XPI size");
  }
  return receipt;
}

export function renderReleaseNotes(version) {
  const changelog = readFileSync(resolveRepositoryPath("CHANGELOG.md"), "utf8");
  const lines = changelog.replaceAll("\r\n", "\n").split("\n");
  const heading = `## ${version}`;
  const start = lines.findIndex((line) => line.trim() === heading);
  if (start < 0) {
    throw new Error(`CHANGELOG.md is missing the frozen ${heading} section`);
  }
  const next = lines.findIndex(
    (line, index) => index > start && /^##\s+/u.test(line),
  );
  const body = lines
    .slice(start + 1, next < 0 ? undefined : next)
    .join("\n")
    .trim();
  if (!body) {
    throw new Error(`${heading} has no release notes`);
  }
  return [
    `# Formula Forge ${version}`,
    "",
    "Windows/Zotero 10 test preview. Manual XPI installation only.",
    "",
    body,
    "",
  ].join("\n");
}

function nextCandidateNumber(directory) {
  return (
    readdirSync(directory, { withFileTypes: true }).reduce((highest, entry) => {
      if (!entry.isDirectory()) return highest;
      const match = /^candidate-(\d+)$/u.exec(entry.name);
      return match ? Math.max(highest, Number(match[1])) : highest;
    }, 0) + 1
  );
}

function withoutFindings(result) {
  return Object.fromEntries(
    Object.entries(result).filter(([key]) => key !== "findings"),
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
  createReleaseCandidate().catch((error) => {
    console.error(formatReleaseError(error));
    process.exitCode = 1;
  });
}
