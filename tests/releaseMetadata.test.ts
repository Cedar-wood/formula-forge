import * as assert from "node:assert/strict";
import {
  copyFileSync,
  existsSync,
  mkdirSync,
  mkdtempSync,
  readFileSync,
  rmSync,
  statSync,
  writeFileSync,
} from "node:fs";
import { tmpdir } from "node:os";
import * as path from "node:path";
import test from "node:test";
import { pathToFileURL } from "node:url";

test("uses a private Formula Forge package and explicit local release commands", () => {
  const details = readJson("package.json");
  const lock = readJson("package-lock.json");
  assert.equal(details.name, "formula-forge");
  assert.equal(details.private, true);
  assert.equal(details.engines.node, ">=22");
  assert.equal(lock.name, details.name);
  assert.equal(lock.packages[""].name, details.name);
  assert.equal(lock.packages[""].engines.node, ">=22");
  assert.equal(details.devDependencies["release-it"], undefined);
  assert.equal(existsSync(".release-it.json"), false);
  assert.match(details.scripts.release, /release-disabled\.mjs/);
  for (const name of [
    "release:verify",
    "release:candidate",
    "release:bundle",
    "release:tag",
    "release:backup",
  ]) {
    assert.match(details.scripts[name], /^node scripts\/release-/);
  }
});

test("records provenance, source, model, and Windows release policy", () => {
  for (const file of [
    "LICENSE",
    "UPSTREAM.md",
    "THIRD_PARTY_NOTICES.md",
    "SOURCE_CODE.md",
    "docs/MODEL_CARD.md",
    "release/release-config.json",
    "release/versions/0.1.0-beta.10.json",
    "release/versions/0.1.0-beta.11.json",
    "release/versions/0.1.0-beta.12.json",
    "release/templates/windows-test-report-v1.json",
    "release/templates/windows-test-report-beta-minimum-v1.json",
    "third_party/licenses/onnxruntime-MIT.txt",
  ]) {
    assert.equal(existsSync(file), true, file);
  }
  const upstream = readFileSync("UPSTREAM.md", "utf8");
  assert.match(upstream, /4aaf837506848b7b01216eae8c3cf97078df7602/);
  assert.match(upstream, /upstream\/zotero-figure-1\.0\.1/);
  const notices = readFileSync("THIRD_PARTY_NOTICES.md", "utf8");
  for (const component of [
    "MuPDF.js",
    "Transformers.js",
    "KaTeX",
    "CodeMirror",
  ]) {
    assert.ok(notices.includes(component), component);
  }
  const source = readFileSync("SOURCE_CODE.md", "utf8");
  assert.match(source, /paired with each manually distributed XPI/);
  assert.match(source, /npm run release:verify/);
  const model = readJson("model-manifest.json");
  const modelCard = readFileSync("docs/MODEL_CARD.md", "utf8");
  assert.ok(modelCard.includes(model.sourceRevision));
  assert.ok(modelCard.includes(model.variants[0].sha256));

  const config = readJson("release/release-config.json");
  const spec = readJson(`release/versions/${detailsVersion()}.json`);
  assert.equal(config.packageName, "formula-forge");
  assert.equal(config.canonicalNodeVersion, "24.20.0");
  assert.equal(config.compatibilityNodeVersion, "22.23.2");
  assert.deepEqual(config.immutableBaseRefs, [
    {
      ref: "refs/tags/upstream/zotero-figure-1.0.1",
      tagObject: "5d83e86430260e2939e1b8028e9cbcee19049843",
      targetCommit: "4f4252cc4f4e246a9aa3ca543ba1f4122b354c69",
    },
    {
      ref: "refs/tags/baseline/formula-forge-0.1.0-beta.10",
      tagObject: "4716826704786345a124ae7d18f9970f89ebabe4",
      targetCommit: "a350e2b68630529977976839d081c61672f32ff2",
    },
  ]);
  assert.equal(config.releaseRecordRoot, "../local-releases/formula-forge");
  assert.equal(
    config.candidateDirectory,
    "../local-releases/formula-forge/.candidates",
  );
  assert.equal(config.updatePolicy, "manual-only");
  assert.equal(config.updateURL, "https://formula-forge.invalid/update.json");
  assert.deepEqual(config.windowsReportTemplates, {
    "windows-full-matrix-v1": "release/templates/windows-test-report-v1.json",
    "beta-minimum-single-platform-v1":
      "release/templates/windows-test-report-beta-minimum-v1.json",
  });
  assert.equal(config.deterministicZip.entryOrder, "lexical-posix-path");
  assert.equal(config.deterministicZip.timestampSource, "SOURCE_DATE_EPOCH");
  assert.equal(config.deterministicZip.fileMode, "0644");
  assert.equal(config.deterministicZip.compressionLevel, 9);
  assert.equal(config.deterministicZip.memoryLevel, 9);
  assert.equal(config.deterministicZip.zip64, false);
  assert.equal(config.deterministicZip.symlinks, "reject");
  assert.equal(config.artifactNames.xpi, "formula-forge-{version}.xpi");
  assert.equal(
    config.artifactNames.source,
    "formula-forge-{version}-source.zip",
  );
  assert.equal(config.securityRules.completedReleaseOverwrite, "reject");
  assert.equal(config.securityRules.forceTag, "reject");
  assert.equal(config.securityRules.credentialCanaryHitsRequired, 0);
  assert.equal(config.securityRules.scanAllGitRefs, true);
  assert.equal(config.securityRules.scanNestedArchives, true);
  assert.deepEqual(config.securityRules.requiredZoteroCanaryRoots, [
    "FORMULA_FORGE_ZOTERO_PROFILE_ROOT",
    "FORMULA_FORGE_ZOTERO_DATA_ROOT",
  ]);
  assert.equal(
    config.securityRules.canaryIdentity,
    "sha256-domain-separated-v1",
  );
  assert.equal(config.securityRules.automaticUpdateManifest, "forbid");
  assert.equal(config.securityRules.sourceArchive, "git-archive-tag-only");
  assert.equal(spec.versionSource, "package.json");
  assert.equal(spec.version, detailsVersion());
  assert.equal(spec.expectedTag, `v${detailsVersion()}`);
  for (const version of ["0.1.0-beta.10", "0.1.0-beta.11"]) {
    const versionSpec = readJson(`release/versions/${version}.json`);
    assert.equal(versionSpec.expectedTag, `v${version}`);
    assert.deepEqual(versionSpec.historicalReleaseTags, []);
    assert.deepEqual(versionSpec.allowedAbandonedTags, []);
    assert.equal(versionSpec.requiredWindowsMatrixRuns, 1);
    assert.equal(versionSpec.rcPromotionRegressionRoundsRequired, 2);
    assert.equal(versionSpec.minimumZoteroVersion, "10.0.0");
    assert.equal(versionSpec.latestZoteroVersion, "10.0.1");
    assert.equal(versionSpec.latestZoteroVersionVerifiedAt, "2026-08-28");
    assert.equal(
      versionSpec.latestZoteroVersionSource,
      "https://www.zotero.org/support/changelog",
    );
  }
  const beta12Spec = readJson("release/versions/0.1.0-beta.12.json");
  assert.equal(beta12Spec.version, "0.1.0-beta.12");
  assert.equal(beta12Spec.expectedTag, "v0.1.0-beta.12");
  assert.equal(beta12Spec.versionSource, "package.json");
  assert.equal(
    beta12Spec.windowsReportProfile,
    "beta-minimum-single-platform-v1",
  );
  assert.deepEqual(beta12Spec.supportedPlatforms, ["windows-11-x64"]);
  assert.deepEqual(beta12Spec.zoteroMatrix, ["10.0.1"]);
  assert.deepEqual(beta12Spec.betaMinimumTarget, {
    osVersion: "Windows 11",
    osBuild: "26200",
    architecture: "x64",
    zoteroVersion: "10.0.1",
  });
  assert.deepEqual(beta12Spec.deferredCompatibilityClaims, [
    {
      id: "windows-10-x64-zotero-10",
      status: "deferred-to-rc",
      claimed: false,
    },
    {
      id: "windows-11-x64-zotero-10.0.0",
      status: "deferred-to-rc",
      claimed: false,
    },
    {
      id: "windows-11-x64-other-zotero-10.0.x",
      status: "deferred-to-rc",
      claimed: false,
    },
  ]);
  assert.equal(beta12Spec.minimumZoteroVersion, "10.0");
  assert.equal(beta12Spec.latestZoteroVersion, "10.0.1");
  assert.equal(beta12Spec.latestZoteroVersionVerifiedAt, "2026-08-29");
  assert.equal(
    beta12Spec.latestZoteroVersionSource,
    "https://www.zotero.org/support/changelog",
  );
  assert.equal(beta12Spec.manualInstallationOnly, true);
  assert.equal(beta12Spec.resultSchemaVersion, 7);
  assert.equal(beta12Spec.requiredWindowsMatrixRuns, 1);
  assert.equal(beta12Spec.rcPromotionRegressionRoundsRequired, 2);
  assert.deepEqual(beta12Spec.releaseCriteria, {
    p0Open: 0,
    p1RegressionsOpen: 0,
    credentialCanaryHits: 0,
    dataLossObserved: false,
    approvalRollbackObserved: false,
    permanentlyStuckTasksObserved: false,
  });
  assert.deepEqual(spec.supportedPlatforms, ["windows-11-x64"]);
  assert.equal(spec.resultSchemaVersion, 7);
  assert.equal(spec.releaseCriteria.credentialCanaryHits, 0);
  assert.match(
    readFileSync("CHANGELOG.md", "utf8"),
    /^# Changelog\r?\n\r?\n## Unreleased/m,
  );
});

test("records beta.11 as an incomplete checkpoint and enables beta.12 candidates", () => {
  const beta12Spec = readJson("release/versions/0.1.0-beta.12.json");
  assert.equal(beta12Spec.releaseEligible, true);
  assert.deepEqual(beta12Spec.historicalReleaseTags, []);
  assert.deepEqual(beta12Spec.allowedAbandonedTags, [
    {
      tag: "v0.1.0-beta.11",
      tagObject: "284a7b3304eec8c6e61d9562d6cb846abb115091",
      targetCommit: "655fe178abd27dc7d78f5d2926b38550e35ff237",
    },
  ]);
});

test("build and release scripts contain deterministic and manual-only guards", () => {
  const build = readFileSync("scripts/build.mjs", "utf8");
  const verifier = readFileSync("scripts/release-verify.mjs", "utf8");
  const tagger = readFileSync("scripts/release-tag.mjs", "utf8");
  const scanner = readFileSync("scripts/credential-canary-scan.mjs", "utf8");
  const recordValidator = readFileSync(
    "scripts/release-record-validation.mjs",
    "utf8",
  );
  assert.match(build, /createDeterministicZip/);
  assert.doesNotMatch(build, /compressDir|prepareUpdateJson|Date\.now\(\)/);
  assert.match(verifier, /Production builds are not reproducible/);
  assert.match(verifier, /worktree.*add/s);
  assert.match(verifier, /clean-double-checkout/);
  assert.match(verifier, /clean-compatibility-checkout/);
  assert.match(verifier, /release-verification-node22\.json/);
  assert.match(
    verifier,
    /SOURCE_DATE_EPOCH: String\(gitMetadata\.epochSeconds\)/,
  );
  assert.match(verifier, /source ZIP archives are not byte-identical/);
  assert.doesNotMatch(verifier, /--format=zip/);
  assert.match(tagger, /Created local annotated tag/);
  assert.match(tagger, /tag\.gpgSign=false/);
  assert.match(tagger, /--no-sign/);
  assert.match(tagger, /refs\/heads\/main/);
  assert.match(tagger, /Formula Forge Maintainer/);
  assert.match(tagger, /createSourceArchiveFromGit/);
  assert.match(tagger, /worktree.*add/s);
  assert.match(tagger, /"ci"[\s\S]*"build"/);
  assert.match(tagger, /XPI rebuilt from the release tag/);
  assert.match(tagger, /candidateManifestSha256/);
  assert.doesNotMatch(tagger, /git\(\["tag"[^\]]*(?:"-f"|"--force")/s);
  assert.match(tagger, /bundle.*create/s);
  assert.match(tagger, /bundle.*verify/s);
  assert.match(tagger, /complete current local ref set/);
  assert.match(tagger, /repositoryRoot: restored/);
  assert.match(tagger, /RECORD-COMPLETE|record\.complete/);
  assert.doesNotMatch(tagger, /git\(\[\s*"push"/s);
  assert.match(scanner, /rev-list", "--objects", "--all/);
  assert.match(scanner, /json-escaped-utf8/);
  assert.match(scanner, /base64url-unpadded/);
  assert.match(recordValidator, /"emptyRuntimeLocksSkipped"/);
  assert.match(build, /chrome\/content\/third-party[\s\S]*onnxruntime-LICENSE/);
  assert.match(
    build,
    /chrome\/content\/third-party[\s\S]*zotero-plugin-toolkit-LICENSE/,
  );

  const candidate = readFileSync("scripts/release-candidate.mjs", "utf8");
  const bundler = readFileSync("scripts/release-bundle.mjs", "utf8");
  for (const material of [
    "CHANGELOG.md",
    "LICENSE",
    "MODEL_CARD.md",
    "RELEASE_NOTES.md",
    "SOURCE_CODE.md",
    "THIRD_PARTY_NOTICES.md",
    "UPSTREAM.md",
  ]) {
    assert.ok(candidate.includes(material), material);
    assert.ok(bundler.includes(material), material);
  }
  assert.match(candidate, /CANDIDATE_ID: candidateName/);
  assert.match(candidate, /nodeVersion: process\.versions\.node/);
  assert.match(candidate, /sourceArchiveSha256/);
  assert.match(candidate, /NODE22-VERIFICATION\.json/);
  assert.match(candidate, /NODE24-VERIFICATION\.json/);
  assert.match(candidate, /credentialCanaryScan\.canaryID/);
  assert.match(bundler, /candidateManifestSha256/);
  assert.match(bundler, /assertReleaseEligible/);
  assert.match(bundler, /getRequiredZoteroCanaryRoots/);
  assert.match(bundler, /Windows report candidate ID/);
  assert.doesNotMatch(candidate, /--format=zip/);
  assert.doesNotMatch(bundler, /--format=zip/);
  assert.equal(
    readJson("release/templates/windows-test-report-v1.json").candidateID,
    "__CANDIDATE_ID__",
  );
  assert.equal(
    readJson("release/templates/windows-test-report-v1.json")
      .credentialCanaryID,
    "__CREDENTIAL_CANARY_ID__",
  );
  assert.equal(
    readJson("release/templates/windows-test-report-v1.json").matrixRun,
    1,
  );
  const minimumTemplate = readJson(
    "release/templates/windows-test-report-beta-minimum-v1.json",
  );
  assert.equal(minimumTemplate.schemaVersion, 2);
  assert.equal(
    minimumTemplate.releaseGateProfile,
    "beta-minimum-single-platform-v1",
  );
  assert.equal(minimumTemplate.environments.length, 1);
  assert.equal(minimumTemplate.checks.length, 5);
});

test("release bundle accepts only direct candidate-N version records", async () => {
  const { resolveCandidateDirectory } = (await importReleaseScript(
    "scripts/release-bundle.mjs",
  )) as {
    resolveCandidateDirectory(options: {
      candidate: string;
      context: Record<string, unknown>;
    }): string;
  };
  const temporary = mkdtempSync(
    path.join(tmpdir(), "formula-forge-candidate-"),
  );
  const version = "0.1.0-beta.11";
  const configuredRoot = path.join(temporary, ".candidates");
  const versionRoot = path.join(configuredRoot, version);
  const valid = path.join(versionRoot, "candidate-2");
  const zero = path.join(versionRoot, "candidate-0");
  const outside = path.join(temporary, "candidate-2");
  mkdirSync(valid, { recursive: true });
  mkdirSync(zero);
  mkdirSync(outside);
  const context = {
    config: { candidateDirectory: configuredRoot },
    version,
  };
  try {
    assert.equal(
      resolveCandidateDirectory({ candidate: valid, context }),
      valid,
    );
    assert.throws(
      () => resolveCandidateDirectory({ candidate: outside, context }),
      /direct candidate-N directory/,
    );
    assert.throws(
      () => resolveCandidateDirectory({ candidate: zero, context }),
      /direct candidate-N directory/,
    );
  } finally {
    rmSync(temporary, { force: true, recursive: true });
  }
});

test("release tag locks the planned local refs and head objects", async () => {
  const {
    assertAllowedReleaseRefs,
    assertImmutableBaseRefBindings,
    assertReleaseCommitAncestry,
    assertReleaseCompletionAnchor,
    assertReleaseHeadObjects,
  } = (await importReleaseScript("scripts/release-tag.mjs")) as {
    assertAllowedReleaseRefs(
      refs: string[],
      options: Record<string, unknown>,
    ): void;
    assertReleaseCompletionAnchor(options: Record<string, string>): void;
    assertReleaseHeadObjects(options: Record<string, string>): void;
    assertReleaseCommitAncestry(options: Record<string, string>): void;
    assertImmutableBaseRefBindings(
      expected: Array<Record<string, string>>,
      actual: Array<Record<string, string>>,
    ): void;
  };
  const context = {
    version: "0.1.0-beta.11",
    names: { tag: "v0.1.0-beta.11" },
  };
  const baseRefs = [
    "refs/heads/main",
    "refs/heads/stabilize/0.1.0-beta.11",
    "refs/tags/baseline/formula-forge-0.1.0-beta.10",
    "refs/tags/upstream/zotero-figure-1.0.1",
  ];
  assert.doesNotThrow(() =>
    assertAllowedReleaseRefs(baseRefs, { context, releaseTagExists: false }),
  );
  const commit = "a".repeat(40);
  assert.doesNotThrow(() =>
    assertReleaseHeadObjects({
      expectedCommit: commit,
      mainCommit: commit,
      stabilizeCommit: commit,
    }),
  );
  assert.throws(
    () =>
      assertReleaseHeadObjects({
        expectedCommit: commit,
        mainCommit: commit,
        stabilizeCommit: "b".repeat(40),
      }),
    /stabilize release commit/,
  );
  assert.doesNotThrow(() =>
    assertReleaseCompletionAnchor({
      expectedCommit: commit,
      expectedTagObject: "tag-object",
      liveTagObject: "tag-object",
      mainCommit: commit,
      stabilizeCommit: commit,
    }),
  );
  assert.throws(
    () =>
      assertReleaseCompletionAnchor({
        expectedCommit: commit,
        expectedTagObject: "tag-object",
        liveTagObject: "moved-tag-object",
        mainCommit: commit,
        stabilizeCommit: commit,
      }),
    /stable release tag object/,
  );
  assert.doesNotThrow(() =>
    assertReleaseCommitAncestry({
      baselineCommit: "b",
      baselineUpstreamMergeBase: "u",
      releaseBaselineMergeBase: "b",
      releaseCommit: "r",
      upstreamCommit: "u",
    }),
  );
  assert.throws(
    () =>
      assertReleaseCommitAncestry({
        baselineCommit: "b",
        baselineUpstreamMergeBase: "u",
        releaseBaselineMergeBase: "unrelated",
        releaseCommit: "r",
        upstreamCommit: "u",
      }),
    /baseline\/release ancestry/,
  );
  const expectedBase = [
    {
      ref: "refs/tags/upstream/zotero-figure-1.0.1",
      tagObject: "c".repeat(40),
      targetCommit: "d".repeat(40),
    },
  ];
  const actualBase = [{ ...expectedBase[0], objectType: "tag" }];
  assert.doesNotThrow(() =>
    assertImmutableBaseRefBindings(expectedBase, actualBase),
  );
  assert.throws(
    () =>
      assertImmutableBaseRefBindings(expectedBase, [
        { ...actualBase[0], tagObject: "e".repeat(40) },
      ]),
    /bindings have changed/,
  );
  assert.doesNotThrow(() =>
    assertAllowedReleaseRefs([...baseRefs, "refs/tags/v0.1.0-beta.11"], {
      context,
      releaseTagExists: true,
    }),
  );
  for (const extra of [
    "refs/heads/tmp/debug",
    "refs/stash",
    "refs/tags/unplanned",
  ]) {
    assert.throws(
      () =>
        assertAllowedReleaseRefs([...baseRefs, extra], {
          context,
          releaseTagExists: false,
        }),
      /refs must be exactly/,
    );
  }
  const nextContext = {
    version: "0.1.0-beta.12",
    names: { tag: "v0.1.0-beta.12" },
  };
  const nextBaseRefs = baseRefs.map((reference) =>
    reference === "refs/heads/stabilize/0.1.0-beta.11"
      ? "refs/heads/stabilize/0.1.0-beta.12"
      : reference,
  );
  assert.doesNotThrow(() =>
    assertAllowedReleaseRefs([...nextBaseRefs, "refs/tags/v0.1.0-beta.11"], {
      context: nextContext,
      historicalRefs: ["refs/tags/v0.1.0-beta.11"],
      releaseTagExists: false,
    }),
  );
});

test("release bundle rejects a self-rehashed material that differs from source", async () => {
  const { verifyCandidateMaterials } = (await importReleaseScript(
    "scripts/release-bundle.mjs",
  )) as {
    verifyCandidateMaterials(options: Record<string, unknown>): void;
  };
  const { renderReleaseNotes } = (await importReleaseScript(
    "scripts/release-candidate.mjs",
  )) as { renderReleaseNotes(version: string): string };
  const { sha256File } = (await importReleaseScript(
    "scripts/release-common.mjs",
  )) as { sha256File(file: string): string };
  const root = mkdtempSync(path.join(tmpdir(), "formula-forge-material-test-"));
  const mappings = new Map([
    ["CHANGELOG.md", "CHANGELOG.md"],
    ["LICENSE", "LICENSE"],
    ["MODEL_CARD.md", "docs/MODEL_CARD.md"],
    ["SOURCE_CODE.md", "SOURCE_CODE.md"],
    ["THIRD_PARTY_NOTICES.md", "THIRD_PARTY_NOTICES.md"],
    ["UPSTREAM.md", "UPSTREAM.md"],
  ]);
  try {
    for (const [artifact, source] of mappings) {
      copyFileSync(source, path.join(root, artifact));
    }
    writeFileSync(
      path.join(root, "RELEASE_NOTES.md"),
      renderReleaseNotes(detailsVersion()),
      "utf8",
    );
    const materials = [...mappings.keys(), "RELEASE_NOTES.md"].map((file) => ({
      file,
      sha256: sha256File(path.join(root, file)),
      size: statSync(path.join(root, file)).size,
    }));
    const candidateManifest = { materials };
    assert.doesNotThrow(() =>
      verifyCandidateMaterials({
        candidateDirectory: root,
        candidateManifest,
        context: { version: detailsVersion() },
      }),
    );

    writeFileSync(path.join(root, "LICENSE"), "self-rehashed replacement\n");
    const license = materials.find(({ file }) => file === "LICENSE")!;
    license.sha256 = sha256File(path.join(root, "LICENSE"));
    license.size = statSync(path.join(root, "LICENSE")).size;
    assert.throws(
      () =>
        verifyCandidateMaterials({
          candidateDirectory: root,
          candidateManifest,
          context: { version: detailsVersion() },
        }),
      /differs from the release commit/,
    );
  } finally {
    rmSync(root, { force: true, recursive: true });
  }
});

function readJson(file: string): any {
  return JSON.parse(readFileSync(file, "utf8"));
}

function detailsVersion(): string {
  return readJson("package.json").version;
}

function importReleaseScript(file: string): Promise<unknown> {
  return runtimeImport(pathToFileURL(path.resolve(file)).href);
}

// eslint-disable-next-line no-new-func -- keep this import native when esbuild bundles tests.
const runtimeImport = Function("specifier", "return import(specifier);") as (
  specifier: string,
) => Promise<unknown>;
