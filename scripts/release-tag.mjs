import {
  existsSync,
  mkdirSync,
  mkdtempSync,
  readFileSync,
  readdirSync,
  rmSync,
} from "node:fs";
import { tmpdir } from "node:os";
import path from "node:path";
import { pathToFileURL } from "node:url";
import {
  assertAllGitObjectsReachable,
  assertCanonicalNode,
  assertExactReleaseArtifactInventory,
  createSourceArchiveFromGit,
  filesAreByteIdentical,
  formatReleaseError,
  getGitMetadata,
  getReleaseRecordPaths,
  git,
  listFiles,
  loadReleaseContext,
  parseArguments,
  publishFileOnceAtomic,
  readJson,
  rebuildReleaseIndex,
  resolveRepositoryPath,
  run,
  sha256File,
  verifyChecksumFile,
  verifyPreparedReleaseRecordLayout,
  writeJsonOnceAtomic,
  writeTextOnceAtomic,
} from "./release-common.mjs";
import {
  verifyCompletedReleaseRecord,
  verifyPreparedReleaseSemantics,
} from "./release-record-validation.mjs";
import {
  createCanaryID,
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
const TAGGED_HISTORY_FILE = "002-tag-created.json";
const RELEASE_TAGGER_NAME = "Formula Forge Maintainer";
const RELEASE_TAGGER_EMAIL = "formula-forge@local.invalid";

export function createReleaseTag() {
  assertCanonicalNode();
  const context = loadReleaseContext();
  assertReleaseEligible(context);
  const gitMetadata = getGitMetadata({ allowDirty: false });
  assertFormalRepositoryContext(context, gitMetadata);
  const record = getReleaseRecordPaths(context);
  if (!existsSync(record.version)) {
    throw new Error(
      `Prepared release record does not exist: ${record.version}`,
    );
  }
  if (!existsSync(record.complete)) {
    verifyPreparedReleaseRecordLayout(context, record);
  }
  assertExactReleaseArtifactInventory(context, record.artifacts);
  verifyChecksumFile(record.artifacts);
  const prepared = readJson(path.join(record.history, PREPARED_HISTORY_FILE));
  assertEqual(context.spec.expectedTag, context.names.tag, "version-spec tag");
  assertEqual(prepared.version, context.version, "prepared version");
  assertEqual(prepared.sourceCommit, gitMetadata.commit, "prepared commit");
  assertEqual(prepared.sourceTree, gitMetadata.tree, "prepared tree");
  assertEqual(prepared.credentialCanaryScan?.hits, 0, "prepared canary hits");

  const reportHash = sha256File(
    path.join(record.artifacts, context.names.reportJson),
  );
  const manifestHash = sha256File(
    path.join(record.artifacts, "RELEASE-MANIFEST.json"),
  );
  const checksumHash = sha256File(
    path.join(record.artifacts, "SHA256SUMS.txt"),
  );
  const xpiHash = sha256File(path.join(record.artifacts, context.names.xpi));
  const candidate = verifyCandidateBinding({
    context,
    gitMetadata,
    prepared,
    record,
    xpiHash,
  });
  verifyReleaseMaterials({ context, record });
  const message = [
    `Formula Forge ${context.version}`,
    "",
    `Release-Commit: ${gitMetadata.commit}`,
    `Release-Manifest-SHA256: ${manifestHash}`,
    `SHA256SUMS-SHA256: ${checksumHash}`,
    `XPI-SHA256: ${xpiHash}`,
    `Windows-Report-SHA256: ${reportHash}`,
    `Candidate-ID: ${candidate.id}`,
    `Candidate-Manifest-SHA256: ${candidate.manifestSha256}`,
    "Distribution: manual-only",
  ].join("\n");

  validatePreparedHistory({
    candidate,
    checksumHash,
    context,
    gitMetadata,
    manifestHash,
    prepared,
    reportHash,
    xpiHash,
  });
  verifyPreparedReleaseSemantics(context, record, prepared);

  if (existsSync(record.complete)) {
    const complete = verifyCompletedReleaseRecord(context, record);
    assertEqual(
      createCanaryID(requireCredentialCanary()),
      complete.credentialCanaryScan.canaryID,
      "current/completed credential canary ID",
    );
    if (!tagExists(context.names.tag)) {
      throw new Error(
        `Completed release tag ${context.names.tag} is missing and must never be recreated`,
      );
    }
    verifyExistingTag(context.names.tag, gitMetadata.commit, message);
    const tagObject = git(["rev-parse", context.names.tag]);
    assertEqual(complete.tagObject, tagObject, "completion tag object");
    assertEqual(complete.candidateID, candidate.id, "completion candidate");
    assertEqual(
      complete.candidateManifestSha256,
      candidate.manifestSha256,
      "completion candidate manifest hash",
    );
    verifyGitBundle({
      bundle: path.join(record.history, complete.gitBundle.file),
      context,
      gitMetadata,
      tagObject,
    });
    rebuildReleaseIndex(context);
    console.log(
      `Existing completed release record is valid: ${record.version}`,
    );
    return context.names.tag;
  }

  const existingTag = tagExists(context.names.tag);
  assertPartialHistoryInventory({ context, existingTag, record });
  const releaseStaging = path.join(
    record.root,
    ".release-staging",
    context.version,
  );
  mkdirSync(releaseStaging, { recursive: true });

  if (existingTag) {
    verifyExistingTag(context.names.tag, gitMetadata.commit, message);
  } else {
    verifyXpiFromRef({
      context,
      gitMetadata,
      record,
      ref: gitMetadata.commit,
      xpiHash,
    });
    verifySourceArchiveFromRef({
      context,
      record,
      ref: gitMetadata.commit,
    });
    git(
      [
        "-c",
        "tag.gpgSign=false",
        "tag",
        "--no-sign",
        "-a",
        context.names.tag,
        gitMetadata.commit,
        "-m",
        message,
      ],
      {
        env: {
          GIT_COMMITTER_EMAIL: RELEASE_TAGGER_EMAIL,
          GIT_COMMITTER_NAME: RELEASE_TAGGER_NAME,
        },
      },
    );
    console.log(
      `Created local annotated tag ${context.names.tag}; nothing was pushed`,
    );
  }
  const tagObject = git(["rev-parse", context.names.tag]);
  verifyExistingTag(context.names.tag, gitMetadata.commit, message);
  verifyXpiFromRef({
    context,
    gitMetadata,
    record,
    ref: context.names.tag,
    xpiHash,
  });
  verifySourceArchiveFromRef({
    context,
    record,
    ref: context.names.tag,
  });
  assertFormalRepositoryContext(context, gitMetadata);
  const gitBundle = ensureGitBundle({
    context,
    gitMetadata,
    record,
    releaseStaging,
    tagObject,
  });

  const tagHistoryFile = path.join(record.history, TAGGED_HISTORY_FILE);
  if (!existsSync(tagHistoryFile)) {
    writeJsonOnceAtomic(
      tagHistoryFile,
      {
        schemaVersion: 1,
        sequence: 2,
        event: "tag-created",
        version: context.version,
        tag: context.names.tag,
        tagObject,
        sourceCommit: gitMetadata.commit,
        candidateID: candidate.id,
        candidateManifestSha256: candidate.manifestSha256,
        recordedAt: new Date().toISOString(),
        releaseManifestSha256: manifestHash,
        checksumFileSha256: checksumHash,
        xpiSha256: xpiHash,
        windowsReportSha256: reportHash,
        gitBundleFile: gitBundle.file,
        gitBundleSha256: gitBundle.sha256,
        gitBundleRefs: gitBundle.refs,
      },
      { temporaryDirectory: releaseStaging },
    );
  }
  validateTaggedHistory({
    candidate,
    checksumHash,
    context,
    gitBundle,
    gitMetadata,
    manifestHash,
    record,
    reportHash,
    tagObject,
    xpiHash,
  });
  assertCompletionHistoryInventory({ context, record });

  const credentialCanaryScan = withoutFindings(
    scanCredentialCanary({
      canary: requireCredentialCanary(),
      includeGitRefs: true,
      includeWorkspace: false,
      roots: [
        record.version,
        ...getStandardReleaseCanaryRoots(context.config.releaseRecordRoot),
        ...getRequiredZoteroCanaryRoots(),
      ],
    }),
  );
  credentialCanaryScan.requiredZoteroRootsScanned = 2;
  assertEqual(
    credentialCanaryScan.canaryID,
    prepared.credentialCanaryScan.canaryID,
    "terminal canary ID",
  );
  // Re-read every live release ref after bundle restore and the terminal scan.
  // A concurrent Git mutation must stop completion instead of producing a
  // marker for a bundle that no longer represents the repository state.
  assertFormalRepositoryContext(context, gitMetadata);
  assertReleaseCompletionAnchor({
    expectedCommit: gitMetadata.commit,
    expectedTagObject: tagObject,
    liveTagObject: git(["rev-parse", context.names.tag]),
    mainCommit: git(["rev-parse", "refs/heads/main"]),
    stabilizeCommit: git([
      "rev-parse",
      `refs/heads/stabilize/${context.version}`,
    ]),
  });
  const history = [PREPARED_HISTORY_FILE, TAGGED_HISTORY_FILE]
    .map((file) => ({
      file,
      sha256: sha256File(path.join(record.history, file)),
    }))
    .sort((left, right) => compareNames(left.file, right.file));
  const completion = {
    schemaVersion: 1,
    version: context.version,
    expectedTag: context.names.tag,
    tagObject,
    sourceCommit: gitMetadata.commit,
    sourceTree: gitMetadata.tree,
    candidateID: candidate.id,
    candidateManifestSha256: candidate.manifestSha256,
    completedAt: new Date().toISOString(),
    xpiSha256: xpiHash,
    releaseManifestSha256: manifestHash,
    checksumFileSha256: checksumHash,
    windowsReportSha256: reportHash,
    gitBundle,
    credentialCanaryScan,
    history,
  };
  // Run the full shared validator, including tag/XPI/source/bundle restore and
  // canary gates, while no completion marker exists. The marker is the final
  // immutable publication and must never advertise an unverified record.
  verifyCompletedReleaseRecord(context, record, { completion });
  assertFormalRepositoryContext(context, gitMetadata);
  assertReleaseCompletionAnchor({
    expectedCommit: gitMetadata.commit,
    expectedTagObject: tagObject,
    liveTagObject: git(["rev-parse", context.names.tag]),
    mainCommit: git(["rev-parse", "refs/heads/main"]),
    stabilizeCommit: git([
      "rev-parse",
      `refs/heads/stabilize/${context.version}`,
    ]),
  });
  writeJsonOnceAtomic(record.complete, completion, {
    temporaryDirectory: releaseStaging,
  });
  try {
    rebuildReleaseIndex(context);
  } catch {
    // INDEX.json is explicitly reconstructible and is not the release fact.
    console.warn(
      "Release record is complete, but INDEX.json could not be rebuilt; rerun release:tag to regenerate it",
    );
  }
  console.log(
    `Completed local release record ${record.version}; ${context.config.recordCompleteFile} was written last`,
  );
  return context.names.tag;
}

function assertReleaseEligible(context) {
  if (context.spec.releaseEligible !== true) {
    throw new Error(
      `${context.version} is not marked releaseEligible in ${context.specFile}`,
    );
  }
}

function verifyReleaseMaterials({ context, record }) {
  for (const [artifact, source] of [
    ["CHANGELOG.md", "CHANGELOG.md"],
    ["LICENSE", "LICENSE"],
    ["MODEL_CARD.md", "docs/MODEL_CARD.md"],
    ["SOURCE_CODE.md", "SOURCE_CODE.md"],
    ["THIRD_PARTY_NOTICES.md", "THIRD_PARTY_NOTICES.md"],
    ["UPSTREAM.md", "UPSTREAM.md"],
  ]) {
    if (
      !filesAreByteIdentical(
        path.join(record.artifacts, artifact),
        resolveRepositoryPath(source),
      )
    ) {
      throw new Error(
        `Release material ${artifact} differs from the release commit`,
      );
    }
  }
  assertEqual(
    readFileSync(path.join(record.artifacts, "RELEASE_NOTES.md"), "utf8"),
    renderReleaseNotes(context.version),
    "release notes derived from CHANGELOG.md",
  );
}

function assertFormalRepositoryContext(context, gitMetadata) {
  const currentMetadata = getGitMetadata({ allowDirty: false });
  assertEqual(
    currentMetadata.commit,
    gitMetadata.commit,
    "stable release HEAD commit",
  );
  assertEqual(
    currentMetadata.tree,
    gitMetadata.tree,
    "stable release HEAD tree",
  );
  assertEqual(
    git(["config", "--local", "--get", "user.name"]),
    RELEASE_TAGGER_NAME,
    "repository release identity name",
  );
  assertEqual(
    git(["config", "--local", "--get", "user.email"]),
    RELEASE_TAGGER_EMAIL,
    "repository release identity email",
  );
  assertReleaseHeadObjects({
    expectedCommit: gitMetadata.commit,
    mainCommit: git(["rev-parse", "refs/heads/main"]),
    stabilizeCommit: git([
      "rev-parse",
      `refs/heads/stabilize/${context.version}`,
    ]),
  });
  const baseRefValues = context.config.immutableBaseRefs.map(({ ref }) => ({
    ref,
    objectType: git(["cat-file", "-t", ref]),
    tagObject: git(["rev-parse", ref]),
    targetCommit: git(["rev-parse", `${ref}^{commit}`]),
  }));
  assertImmutableBaseRefBindings(
    context.config.immutableBaseRefs,
    baseRefValues,
  );
  const [upstream, baseline] = context.config.immutableBaseRefs;
  assertReleaseCommitAncestry({
    baselineCommit: baseline.targetCommit,
    baselineUpstreamMergeBase: git([
      "merge-base",
      upstream.targetCommit,
      baseline.targetCommit,
    ]),
    releaseBaselineMergeBase: git([
      "merge-base",
      baseline.targetCommit,
      gitMetadata.commit,
    ]),
    releaseCommit: gitMetadata.commit,
    upstreamCommit: upstream.targetCommit,
  });
  const refs = git(["for-each-ref", "--format=%(refname)"])
    .split(/\r?\n/u)
    .filter(Boolean);
  assertAllowedReleaseRefs(refs, {
    context,
    historicalRefs: getVerifiedHistoricalReleaseRefs(context),
    releaseTagExists: tagExists(context.names.tag),
  });
}

export function assertImmutableBaseRefBindings(expected, actual) {
  const normalize = (entry) => ({
    ref: entry.ref,
    objectType: entry.objectType,
    tagObject: entry.tagObject,
    targetCommit: entry.targetCommit,
  });
  if (
    JSON.stringify(actual.map(normalize)) !==
    JSON.stringify(
      expected.map((entry) => normalize({ ...entry, objectType: "tag" })),
    )
  ) {
    throw new Error("Immutable upstream/baseline tag bindings have changed");
  }
}

export function assertReleaseHeadObjects({
  expectedCommit,
  mainCommit,
  stabilizeCommit,
}) {
  assertEqual(mainCommit, expectedCommit, "main release commit");
  assertEqual(stabilizeCommit, expectedCommit, "stabilize release commit");
}

export function assertReleaseCompletionAnchor({
  expectedCommit,
  expectedTagObject,
  liveTagObject,
  mainCommit,
  stabilizeCommit,
}) {
  assertReleaseHeadObjects({ expectedCommit, mainCommit, stabilizeCommit });
  assertEqual(liveTagObject, expectedTagObject, "stable release tag object");
}

export function assertReleaseCommitAncestry({
  baselineCommit,
  baselineUpstreamMergeBase,
  releaseBaselineMergeBase,
  releaseCommit,
  upstreamCommit,
}) {
  assertEqual(
    baselineUpstreamMergeBase,
    upstreamCommit,
    "upstream/baseline ancestry",
  );
  assertEqual(
    releaseBaselineMergeBase,
    baselineCommit,
    `baseline/release ancestry for ${releaseCommit}`,
  );
}

export function assertAllowedReleaseRefs(
  refs,
  { context, historicalRefs = [], releaseTagExists = false },
) {
  const allowed = [
    "refs/heads/main",
    `refs/heads/stabilize/${context.version}`,
    "refs/tags/baseline/formula-forge-0.1.0-beta.10",
    "refs/tags/upstream/zotero-figure-1.0.1",
    ...historicalRefs,
    ...(releaseTagExists ? [`refs/tags/${context.names.tag}`] : []),
  ].sort(compareNames);
  const actual = [...refs].sort(compareNames);
  if (JSON.stringify(actual) !== JSON.stringify(allowed)) {
    throw new Error(
      `Release repository refs must be exactly ${allowed.join(", ")}; got ${actual.join(", ")}`,
    );
  }
}

function getVerifiedHistoricalReleaseRefs(context) {
  const currentRecord = getReleaseRecordPaths(context);
  const historicalRefs = [];
  const verifiedHistoricalTags = new Set();
  if (existsSync(currentRecord.root)) {
    for (const entry of readdirSync(currentRecord.root, {
      withFileTypes: true,
    })) {
      if (
        !entry.isDirectory() ||
        entry.name.startsWith(".") ||
        entry.name === context.version
      ) {
        continue;
      }
      const completeFile = path.join(
        currentRecord.root,
        entry.name,
        context.config.recordCompleteFile,
      );
      if (!existsSync(completeFile)) continue;
      const complete = readJson(completeFile);
      if (!/^v0\.1\.0-(?:beta|rc)\.\d+$/u.test(complete.expectedTag ?? "")) {
        throw new Error(`Historical release ${entry.name} has an unsafe tag`);
      }
      assertEqual(complete.version, entry.name, "historical record version");
      const trackedBinding = context.spec.historicalReleaseTags.find(
        ({ tag }) => tag === complete.expectedTag,
      );
      if (
        !trackedBinding ||
        trackedBinding.tagObject !== complete.tagObject ||
        trackedBinding.targetCommit !== complete.sourceCommit
      ) {
        throw new Error(
          `Historical release ${entry.name} is not exactly bound by the current version spec`,
        );
      }
      verifyHistoricalTag(
        complete.expectedTag,
        complete.tagObject,
        complete.sourceCommit,
      );
      verifyHistoricalCompletedRecordWithTaggedValidator({
        recordDirectory: path.join(currentRecord.root, entry.name),
        tag: complete.expectedTag,
      });
      verifiedHistoricalTags.add(complete.expectedTag);
      historicalRefs.push(`refs/tags/${complete.expectedTag}`);
    }
  }
  if (
    context.spec.historicalReleaseTags.some(
      ({ tag }) => !verifiedHistoricalTags.has(tag),
    )
  ) {
    throw new Error(
      "A tracked historical release tag has no completed local record",
    );
  }
  for (const abandoned of context.spec.allowedAbandonedTags) {
    if (
      !/^v0\.1\.0-(?:beta|rc)\.\d+$/u.test(abandoned?.tag ?? "") ||
      !/^[a-f0-9]{40}$/u.test(abandoned?.tagObject ?? "") ||
      !/^[a-f0-9]{40}$/u.test(abandoned?.targetCommit ?? "")
    ) {
      throw new Error("Version spec has an invalid abandoned tag binding");
    }
    verifyHistoricalTag(
      abandoned.tag,
      abandoned.tagObject,
      abandoned.targetCommit,
    );
    historicalRefs.push(`refs/tags/${abandoned.tag}`);
  }
  if (new Set(historicalRefs).size !== historicalRefs.length) {
    throw new Error("Historical release tag bindings contain duplicates");
  }
  return historicalRefs.sort(compareNames);
}

function verifyHistoricalCompletedRecordWithTaggedValidator({
  recordDirectory,
  tag,
}) {
  const temporary = mkdtempSync(
    path.join(tmpdir(), "formula-forge-historical-validator-"),
  );
  const checkout = path.join(temporary, "checkout");
  let worktreeAdded = false;
  try {
    git(["worktree", "add", "--detach", checkout, tag]);
    worktreeAdded = true;
    const validator = path.join(
      checkout,
      "scripts",
      "release-record-validation.mjs",
    );
    if (!existsSync(validator)) {
      throw new Error(
        `Historical release ${tag} has no tagged record validator`,
      );
    }
    run(
      process.execPath,
      [validator, "--record-version-dir", recordDirectory],
      { cwd: checkout, stdio: "inherit" },
    );
  } finally {
    if (worktreeAdded) {
      try {
        git(["worktree", "remove", "--force", checkout]);
      } catch (error) {
        console.error(
          formatReleaseError(
            new Error(
              `Failed to remove historical validator worktree: ${error instanceof Error ? error.message : String(error)}`,
            ),
          ),
        );
      }
    }
    rmSync(temporary, { force: true, recursive: true });
  }
}

function verifyHistoricalTag(tag, tagObject, targetCommit) {
  if (!tagExists(tag)) {
    throw new Error(`Immutable historical tag ${tag} is missing`);
  }
  assertEqual(
    git(["rev-parse", tag]),
    tagObject,
    `historical tag object ${tag}`,
  );
  assertEqual(
    git(["rev-parse", `${tag}^{commit}`]),
    targetCommit,
    `historical tag target ${tag}`,
  );
}

function validatePreparedHistory({
  candidate,
  checksumHash,
  context,
  gitMetadata,
  manifestHash,
  prepared,
  reportHash,
  xpiHash,
}) {
  assertEqual(prepared.schemaVersion, 1, "prepared history schema");
  assertEqual(prepared.sequence, 1, "prepared history sequence");
  assertEqual(prepared.event, "bundle-prepared", "prepared history event");
  assertEqual(prepared.version, context.version, "prepared version");
  assertEqual(prepared.expectedTag, context.names.tag, "prepared tag");
  assertEqual(prepared.sourceCommit, gitMetadata.commit, "prepared commit");
  assertEqual(prepared.sourceTree, gitMetadata.tree, "prepared tree");
  assertEqual(
    prepared.releaseManifestSha256,
    manifestHash,
    "prepared release manifest hash",
  );
  assertEqual(
    prepared.checksumFileSha256,
    checksumHash,
    "prepared checksum hash",
  );
  assertEqual(prepared.xpiSha256, xpiHash, "prepared XPI hash");
  assertEqual(prepared.candidateID, candidate.id, "prepared candidate ID");
  assertEqual(
    prepared.candidateManifestFile,
    "CANDIDATE-MANIFEST.json",
    "prepared candidate manifest filename",
  );
  assertEqual(
    prepared.candidateManifestSha256,
    candidate.manifestSha256,
    "prepared candidate manifest hash",
  );
  assertEqual(
    prepared.credentialCanaryScan?.status,
    "passed",
    "prepared canary status",
  );
  assertEqual(prepared.credentialCanaryScan?.hits, 0, "prepared canary hits");
  assertEqual(
    prepared.credentialCanaryScan?.requiredZoteroRootsScanned,
    2,
    "prepared Zotero roots scanned",
  );
  if (!/^[a-f0-9]{64}$/u.test(prepared.credentialCanaryScan?.canaryID ?? "")) {
    throw new Error("Prepared history has an invalid credential canary ID");
  }
  if (
    typeof prepared.recordedAt !== "string" ||
    !Number.isFinite(Date.parse(prepared.recordedAt))
  ) {
    throw new Error("Prepared history requires a valid recordedAt timestamp");
  }
  const releaseManifest = readJson(
    path.join(
      getReleaseRecordPaths(context).artifacts,
      "RELEASE-MANIFEST.json",
    ),
  );
  assertEqual(
    releaseManifest.windowsReport?.sha256,
    reportHash,
    "prepared Windows report hash",
  );
  const report = readJson(
    path.join(
      getReleaseRecordPaths(context).artifacts,
      context.names.reportJson,
    ),
  );
  assertEqual(
    report.credentialCanaryID,
    prepared.credentialCanaryScan.canaryID,
    "prepared/report credential canary ID",
  );
  assertEqual(
    releaseManifest.credentialCanaryScan?.canaryID,
    prepared.credentialCanaryScan.canaryID,
    "prepared/release-manifest credential canary ID",
  );
}

function validateTaggedHistory({
  candidate,
  checksumHash,
  context,
  gitBundle,
  gitMetadata,
  manifestHash,
  record,
  reportHash,
  tagObject,
  xpiHash,
}) {
  const tagged = readJson(path.join(record.history, TAGGED_HISTORY_FILE));
  assertEqual(tagged.schemaVersion, 1, "tag history schema");
  assertEqual(tagged.sequence, 2, "tag history sequence");
  assertEqual(tagged.event, "tag-created", "tag history event");
  assertEqual(tagged.version, context.version, "tag history version");
  assertEqual(tagged.tag, context.names.tag, "tag history tag");
  assertEqual(tagged.tagObject, tagObject, "tag history tag object");
  assertEqual(tagged.sourceCommit, gitMetadata.commit, "tag history commit");
  assertEqual(tagged.candidateID, candidate.id, "tag history candidate");
  assertEqual(
    tagged.candidateManifestSha256,
    candidate.manifestSha256,
    "tag history candidate manifest hash",
  );
  assertEqual(
    tagged.releaseManifestSha256,
    manifestHash,
    "tag history release manifest hash",
  );
  assertEqual(
    tagged.checksumFileSha256,
    checksumHash,
    "tag history checksum hash",
  );
  assertEqual(tagged.xpiSha256, xpiHash, "tag history XPI hash");
  assertEqual(
    tagged.windowsReportSha256,
    reportHash,
    "tag history Windows report hash",
  );
  assertEqual(tagged.gitBundleFile, gitBundle.file, "tag history bundle file");
  assertEqual(
    tagged.gitBundleSha256,
    gitBundle.sha256,
    "tag history bundle hash",
  );
  if (JSON.stringify(tagged.gitBundleRefs) !== JSON.stringify(gitBundle.refs)) {
    throw new Error("Tag history Git bundle refs differ from the verified set");
  }
  if (
    typeof tagged.recordedAt !== "string" ||
    !Number.isFinite(Date.parse(tagged.recordedAt))
  ) {
    throw new Error("Tag history requires a valid recordedAt timestamp");
  }
}

export function assertPartialHistoryInventory({
  context,
  existingTag,
  record,
}) {
  const bundle = `${context.version}.bundle`;
  const allowed = existingTag
    ? [
        [PREPARED_HISTORY_FILE],
        [PREPARED_HISTORY_FILE, bundle],
        [PREPARED_HISTORY_FILE, bundle, `${bundle}.sha256`],
        [
          PREPARED_HISTORY_FILE,
          TAGGED_HISTORY_FILE,
          bundle,
          `${bundle}.sha256`,
        ],
      ]
    : [[PREPARED_HISTORY_FILE]];
  const actual = listFiles(record.history);
  if (
    !allowed.some((expected) =>
      arraysEqual(actual, expected.sort(compareNames)),
    )
  ) {
    throw new Error(
      "Prepared release history has an unexpected state or extra files",
    );
  }
}

function assertCompletionHistoryInventory({ context, record }) {
  const bundle = `${context.version}.bundle`;
  const expected = [
    PREPARED_HISTORY_FILE,
    TAGGED_HISTORY_FILE,
    bundle,
    `${bundle}.sha256`,
  ].sort(compareNames);
  if (!arraysEqual(listFiles(record.history), expected)) {
    throw new Error("Release history contains unexpected or missing files");
  }
}

function arraysEqual(left, right) {
  return JSON.stringify(left) === JSON.stringify(right);
}

function verifyCandidateBinding({
  context,
  gitMetadata,
  prepared,
  record,
  xpiHash,
}) {
  const releaseManifest = readJson(
    path.join(record.artifacts, "RELEASE-MANIFEST.json"),
  );
  const candidateManifestFile = path.join(
    record.artifacts,
    "CANDIDATE-MANIFEST.json",
  );
  const candidateManifest = readJson(candidateManifestFile);
  const manifestSha256 = sha256File(candidateManifestFile);
  const candidateID = releaseManifest.candidate?.id;
  if (!/^candidate-[1-9][0-9]*$/u.test(candidateID ?? "")) {
    throw new Error("Release manifest has an invalid candidate ID");
  }
  assertEqual(
    releaseManifest.candidate?.manifestSha256,
    manifestSha256,
    "release-manifest candidate manifest hash",
  );
  assertEqual(
    releaseManifest.candidate?.manifestFile,
    "CANDIDATE-MANIFEST.json",
    "release-manifest candidate manifest filename",
  );
  assertEqual(prepared.candidateID, candidateID, "prepared candidate ID");
  assertEqual(
    prepared.candidateManifestFile,
    "CANDIDATE-MANIFEST.json",
    "prepared candidate manifest filename",
  );
  assertEqual(
    prepared.candidateManifestSha256,
    manifestSha256,
    "prepared candidate manifest hash",
  );
  assertEqual(candidateManifest.candidateID, candidateID, "candidate ID");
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
  assertEqual(candidateManifest.xpiSha256, xpiHash, "candidate XPI hash");
  assertEqual(
    candidateManifest.sourceArchiveSha256,
    sha256File(path.join(record.artifacts, context.names.source)),
    "candidate source archive hash",
  );
  assertEqual(
    candidateManifest.reportFile,
    context.names.reportJson,
    "candidate report filename",
  );
  const compatibilityReceiptFile = path.join(
    record.artifacts,
    COMPATIBILITY_RECEIPT_FILE,
  );
  const compatibilityReceipt = validateCompatibilityVerification({
    context,
    gitMetadata,
    receipt: readJson(compatibilityReceiptFile),
  });
  assertEqual(
    candidateManifest.compatibilityVerification?.file,
    COMPATIBILITY_RECEIPT_FILE,
    "candidate compatibility receipt filename",
  );
  assertEqual(
    candidateManifest.compatibilityVerification?.sha256,
    sha256File(compatibilityReceiptFile),
    "candidate compatibility receipt hash",
  );
  const canonicalReceiptFile = path.join(
    record.artifacts,
    CANONICAL_RECEIPT_FILE,
  );
  const canonicalReceipt = validateCanonicalVerification({
    context,
    gitMetadata,
    receipt: readJson(canonicalReceiptFile),
  });
  assertEqual(
    candidateManifest.canonicalVerification?.file,
    CANONICAL_RECEIPT_FILE,
    "candidate canonical receipt filename",
  );
  assertEqual(
    candidateManifest.canonicalVerification?.sha256,
    sha256File(canonicalReceiptFile),
    "candidate canonical receipt hash",
  );
  assertEqual(
    canonicalReceipt.xpiSha256,
    candidateManifest.xpiSha256,
    "canonical/candidate XPI hash",
  );
  assertEqual(
    canonicalReceipt.sourceArchiveSha256,
    candidateManifest.sourceArchiveSha256,
    "canonical/candidate source archive hash",
  );
  assertEqual(
    compatibilityReceipt.credentialCanaryScan.canaryID,
    canonicalReceipt.credentialCanaryScan.canaryID,
    "receipt credential canary ID",
  );
  assertEqual(
    candidateManifest.credentialCanaryScan?.canaryID,
    canonicalReceipt.credentialCanaryScan.canaryID,
    "candidate credential canary ID",
  );
  assertEqual(
    releaseManifest.build?.compatibilityVerification?.sha256,
    sha256File(compatibilityReceiptFile),
    "release compatibility receipt hash",
  );
  assertEqual(
    releaseManifest.build?.canonicalVerification?.sha256,
    sha256File(canonicalReceiptFile),
    "release canonical receipt hash",
  );
  assertEqual(
    releaseManifest.credentialCanaryScan?.canaryID,
    canonicalReceipt.credentialCanaryScan.canaryID,
    "release credential canary ID",
  );
  return { id: candidateID, manifestSha256 };
}

function verifyXpiFromRef({ context, gitMetadata, record, ref, xpiHash }) {
  const npmExecPath = process.env.npm_execpath;
  if (!npmExecPath) {
    throw new Error(
      "release:tag must run through npm so the tagged checkout can execute npm ci",
    );
  }
  const temporary = mkdtempSync(
    path.join(tmpdir(), "formula-forge-tag-build-"),
  );
  const checkout = path.join(temporary, "checkout");
  let worktreeAdded = false;
  try {
    git(["worktree", "add", "--detach", checkout, ref]);
    worktreeAdded = true;
    const environment = {
      SOURCE_DATE_EPOCH: String(gitMetadata.epochSeconds),
    };
    run(process.execPath, [npmExecPath, "ci", "--no-audit", "--no-fund"], {
      cwd: checkout,
      env: environment,
      stdio: "inherit",
    });
    run(process.execPath, [npmExecPath, "run", "build"], {
      cwd: checkout,
      env: environment,
      stdio: "inherit",
    });
    const rebuilt = path.join(checkout, context.config.buildXpi);
    const validation = validateXpi({
      context,
      expectedGitMetadata: gitMetadata,
      file: rebuilt,
      requireCleanBuild: true,
    });
    assertEqual(validation.xpiSha256, xpiHash, "tag-checkout XPI hash");
    const released = path.join(record.artifacts, context.names.xpi);
    if (!filesAreByteIdentical(rebuilt, released)) {
      throw new Error("XPI rebuilt from the release tag is not byte-identical");
    }
  } finally {
    if (worktreeAdded) {
      try {
        git(["worktree", "remove", "--force", checkout]);
      } catch (error) {
        console.error(
          formatReleaseError(
            new Error(
              `Failed to remove tagged build worktree: ${error instanceof Error ? error.message : String(error)}`,
            ),
          ),
        );
      }
    }
    rmSync(temporary, { force: true, recursive: true });
  }
}

function verifySourceArchiveFromRef({ context, record, ref }) {
  const temporary = mkdtempSync(
    path.join(tmpdir(), "formula-forge-tag-archive-"),
  );
  try {
    const rebuilt = path.join(temporary, context.names.source);
    createSourceArchiveFromGit({
      context,
      outputFile: rebuilt,
      ref,
    });
    const released = path.join(record.artifacts, context.names.source);
    assertEqual(
      sha256File(rebuilt),
      sha256File(released),
      "source archive rebuilt from release tag",
    );
    if (!filesAreByteIdentical(rebuilt, released)) {
      throw new Error(
        "source archive rebuilt from release tag is not byte-identical",
      );
    }
  } finally {
    rmSync(temporary, { force: true, recursive: true });
  }
}

function ensureGitBundle({
  context,
  gitMetadata,
  record,
  releaseStaging,
  tagObject,
}) {
  const file = `${context.version}.bundle`;
  const bundle = path.join(record.history, file);
  if (!existsSync(bundle)) {
    const temporary = path.join(releaseStaging, `.part-${file}-${process.pid}`);
    rmSync(temporary, { force: true });
    try {
      git(["bundle", "create", temporary, "--all"]);
      verifyGitBundle({
        bundle: temporary,
        context,
        gitMetadata,
        tagObject,
      });
      publishFileOnceAtomic(temporary, bundle);
    } catch (error) {
      rmSync(temporary, { force: true });
      throw error;
    } finally {
      rmSync(temporary, { force: true });
    }
  }
  const refs = verifyGitBundle({ bundle, context, gitMetadata, tagObject });
  const sha256 = sha256File(bundle);
  const checksumFile = `${file}.sha256`;
  writeTextOnceAtomic(
    path.join(record.history, checksumFile),
    `${sha256}  ${file}\n`,
    { temporaryDirectory: releaseStaging },
  );
  return {
    file,
    sha256,
    checksumFile,
    checksumFileSha256: sha256File(path.join(record.history, checksumFile)),
    refs,
  };
}

function verifyGitBundle({ bundle, context, gitMetadata, tagObject }) {
  git(["bundle", "verify", bundle]);
  const currentRefNames = git(["for-each-ref", "--format=%(refname)"])
    .split(/\r?\n/u)
    .filter(Boolean);
  assertAllowedReleaseRefs(currentRefNames, {
    context,
    historicalRefs: getVerifiedHistoricalReleaseRefs(context),
    releaseTagExists: true,
  });
  const expectedRefs = git([
    "for-each-ref",
    "--format=%(objectname) %(refname)",
  ])
    .split(/\r?\n/u)
    .filter(Boolean);
  expectedRefs.push(`${git(["rev-parse", "HEAD"])} HEAD`);
  const bundledRefs = new Set(
    git(["bundle", "list-heads", bundle]).split(/\r?\n/u).filter(Boolean),
  );
  const expectedRefSet = new Set(expectedRefs);
  if (
    bundledRefs.size !== expectedRefSet.size ||
    [...expectedRefSet].some((reference) => !bundledRefs.has(reference))
  ) {
    throw new Error(
      "Git bundle refs differ from the complete current local ref set",
    );
  }

  const temporary = mkdtempSync(
    path.join(tmpdir(), "formula-forge-bundle-restore-"),
  );
  const restored = path.join(temporary, "restored");
  try {
    git(
      [
        "clone",
        "--quiet",
        "--no-checkout",
        "--branch",
        context.names.tag,
        bundle,
        restored,
      ],
      { cwd: temporary },
    );
    const safeRestore = {
      cwd: restored,
      env: { GIT_CONFIG_VALUE_0: restored },
    };
    assertAllGitObjectsReachable(restored);
    assertEqual(
      git(["rev-parse", "HEAD"], safeRestore),
      gitMetadata.commit,
      "restored bundle commit",
    );
    assertEqual(
      git(["rev-parse", "HEAD^{tree}"], safeRestore),
      gitMetadata.tree,
      "restored bundle tree",
    );
    assertEqual(
      git(["rev-parse", context.names.tag], safeRestore),
      tagObject,
      "restored bundle tag object",
    );
    const restoredCanaryScan = scanCredentialCanary({
      canary: requireCredentialCanary(),
      includeAllGitObjects: true,
      includeGitRefs: true,
      includeWorkspace: false,
      repositoryRoot: restored,
    });
    assertEqual(restoredCanaryScan.hits, 0, "restored bundle canary hits");
  } finally {
    rmSync(temporary, { force: true, recursive: true });
  }
  return [...expectedRefSet].sort(compareNames);
}

function verifyExistingTag(tag, commit, message) {
  const type = git(["cat-file", "-t", tag]);
  if (type !== "tag") throw new Error(`${tag} is not an annotated tag`);
  assertEqual(git(["rev-parse", `${tag}^{}`]), commit, "existing tag target");
  const tagObjectContents = git(["cat-file", "-p", tag]);
  const separator = tagObjectContents.indexOf("\n\n");
  if (separator < 0) throw new Error(`${tag} has malformed tag contents`);
  const headers = tagObjectContents.slice(0, separator);
  const actualMessage = tagObjectContents.slice(separator + 2);
  const headerLines = headers.split("\n");
  const taggerLines = headerLines.filter((line) => line.startsWith("tagger "));
  if (
    taggerLines.length !== 1 ||
    !new RegExp(
      `^tagger ${escapeRegularExpression(RELEASE_TAGGER_NAME)} <${escapeRegularExpression(RELEASE_TAGGER_EMAIL)}> \\d+ [+-]\\d{4}$`,
      "mu",
    ).test(taggerLines[0])
  ) {
    throw new Error(`${tag} does not use the fixed local release tagger`);
  }
  assertEqual(
    headerLines.filter((line) => line.startsWith("tag ")).join("\n"),
    `tag ${tag}`,
    "annotated tag header name",
  );
  if (/-----BEGIN (?:PGP|SSH) SIGNATURE-----/u.test(tagObjectContents)) {
    throw new Error(`${tag} must be an ordinary unsigned annotated tag`);
  }
  if (actualMessage !== message) {
    throw new Error(
      `Existing tag ${tag} message differs from the release record`,
    );
  }
}

function escapeRegularExpression(value) {
  return value.replace(/[.*+?^${}()|[\]\\]/gu, "\\$&");
}

function tagExists(tag) {
  try {
    git(["show-ref", "--verify", "--quiet", `refs/tags/${tag}`]);
    return true;
  } catch {
    return false;
  }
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

function compareNames(left, right) {
  return left < right ? -1 : left > right ? 1 : 0;
}

const isDirectRun =
  process.argv[1] && import.meta.url === pathToFileURL(process.argv[1]).href;
if (isDirectRun) {
  try {
    parseArguments(process.argv.slice(2));
    createReleaseTag();
  } catch (error) {
    console.error(formatReleaseError(error));
    process.exitCode = 1;
  }
}
