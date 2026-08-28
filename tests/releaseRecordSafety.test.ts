import * as assert from "node:assert/strict";
import { spawnSync } from "node:child_process";
import {
  existsSync,
  mkdirSync,
  mkdtempSync,
  readFileSync,
  readdirSync,
  rmSync,
  writeFileSync,
} from "node:fs";
import { tmpdir } from "node:os";
import * as path from "node:path";
import test from "node:test";
import { pathToFileURL } from "node:url";

test("immutable record publication never replaces an existing value", async () => {
  const { writeTextOnceAtomic } = (await importReleaseScript(
    "scripts/release-common.mjs",
  )) as {
    writeTextOnceAtomic(file: string, value: string): { existing: boolean };
  };
  const root = mkdtempSync(path.join(tmpdir(), "formula-forge-once-test-"));
  const target = path.join(root, "RECORD-COMPLETE.json");
  try {
    assert.deepEqual(writeTextOnceAtomic(target, "first\n"), {
      existing: false,
    });
    assert.deepEqual(writeTextOnceAtomic(target, "first\n"), {
      existing: true,
    });
    assert.throws(
      () => writeTextOnceAtomic(target, "second\n"),
      /Refusing to overwrite different immutable record/,
    );
    assert.equal(readFileSync(target, "utf8"), "first\n");
    assert.deepEqual(readdirSync(root), ["RECORD-COMPLETE.json"]);
  } finally {
    rmSync(root, { force: true, recursive: true });
  }
});

test("immutable binary publication cannot replace a competing file", async () => {
  const { publishFileOnceAtomic } = (await importReleaseScript(
    "scripts/release-common.mjs",
  )) as {
    publishFileOnceAtomic(
      source: string,
      target: string,
    ): { existing: boolean };
  };
  const root = mkdtempSync(path.join(tmpdir(), "formula-forge-link-test-"));
  const source = path.join(root, "candidate.bundle");
  const target = path.join(root, "release.bundle");
  try {
    writeFileSync(source, "bundle-one\n", "utf8");
    assert.deepEqual(publishFileOnceAtomic(source, target), {
      existing: false,
    });
    assert.deepEqual(publishFileOnceAtomic(source, target), {
      existing: true,
    });

    // The initial publication is a hard link. Remove that temporary source name
    // before simulating a distinct competing candidate, just as ensureGitBundle
    // does after publishing its temporary file.
    rmSync(source);
    writeFileSync(source, "bundle-two\n", "utf8");
    assert.throws(
      () => publishFileOnceAtomic(source, target),
      /Refusing to overwrite different immutable file/,
    );
    assert.equal(readFileSync(target, "utf8"), "bundle-one\n");
  } finally {
    rmSync(root, { force: true, recursive: true });
  }
});

test("release errors redact every credential canary text representation", async () => {
  const { formatReleaseError } = (await importReleaseScript(
    "scripts/release-common.mjs",
  )) as {
    formatReleaseError(error: unknown): string;
  };
  const variable = "FORMULA_FORGE_CREDENTIAL_CANARY";
  const previous = process.env[variable];
  const canary = ['ff-canary-line\nquote"', "20260828"].join("-");
  const bytes = Buffer.from(canary, "utf8");
  const base64 = bytes.toString("base64");
  const representations = [
    canary,
    JSON.stringify(canary).slice(1, -1),
    encodeURIComponent(canary),
    base64,
    base64.replace(/=+$/u, ""),
    base64.replaceAll("+", "-").replaceAll("/", "_"),
  ];
  try {
    process.env[variable] = canary;
    for (const representation of representations) {
      const output = formatReleaseError(
        new Error(`unsafe ref or dirty path: ${representation}`),
      );
      for (const candidate of representations) {
        assert.equal(output.includes(candidate), false);
      }
      assert.match(output, /REDACTED-CANARY/);
    }
  } finally {
    if (previous === undefined) delete process.env[variable];
    else process.env[variable] = previous;
  }
});

test("release Git object closure rejects and scans unreachable blobs", async () => {
  const { assertAllGitObjectsReachable } = (await importReleaseScript(
    "scripts/release-common.mjs",
  )) as {
    assertAllGitObjectsReachable(repositoryRoot: string): { objects: number };
  };
  const { scanCredentialCanary } = (await importReleaseScript(
    "scripts/credential-canary-scan.mjs",
  )) as {
    scanCredentialCanary(options: Record<string, unknown>): {
      gitBlobsScanned: number;
      hits: number;
    };
  };
  const root = mkdtempSync(
    path.join(tmpdir(), "formula-forge-git-object-closure-"),
  );
  const repository = path.join(root, "repository");
  const canary = "ff-unreachable-object-canary-20260828";
  try {
    mkdirSync(repository);
    runGit(repository, ["init", "--quiet"]);
    runGit(repository, ["config", "user.name", "Formula Forge Test"]);
    runGit(repository, ["config", "user.email", "test@formula-forge.invalid"]);
    writeFileSync(path.join(repository, "tracked.txt"), "safe\n", "utf8");
    runGit(repository, ["add", "tracked.txt"]);
    runGit(repository, ["commit", "--quiet", "-m", "safe commit"]);
    assert.doesNotThrow(() => assertAllGitObjectsReachable(repository));

    runGit(repository, ["hash-object", "-w", "--stdin"], canary);
    assert.throws(
      () => assertAllGitObjectsReachable(repository),
      /differs from the exact refs-reachable closure/,
    );
    assert.equal(
      scanCredentialCanary({
        canary,
        failOnHit: false,
        includeAllGitObjects: false,
        includeGitRefs: true,
        includeWorkspace: false,
        repositoryRoot: repository,
      }).hits,
      0,
    );
    const allObjectScan = scanCredentialCanary({
      canary,
      failOnHit: false,
      includeAllGitObjects: true,
      includeGitRefs: true,
      includeWorkspace: false,
      repositoryRoot: repository,
    });
    assert.equal(allObjectScan.hits, 1);
    assert.equal(allObjectScan.gitBlobsScanned, 2);
  } finally {
    rmSync(root, { force: true, recursive: true });
  }
});

test("release backup rejects equal and bidirectionally nested roots", async () => {
  const { assertReleaseBackupPathsAreDisjoint } = (await importReleaseScript(
    "scripts/release-backup.mjs",
  )) as {
    assertReleaseBackupPathsAreDisjoint(source: string, target: string): void;
  };
  const root = mkdtempSync(path.join(tmpdir(), "formula-forge-backup-test-"));
  try {
    const source = path.join(root, "source");
    const sibling = path.join(root, "backup");
    assert.doesNotThrow(() =>
      assertReleaseBackupPathsAreDisjoint(source, sibling),
    );
    assert.throws(
      () => assertReleaseBackupPathsAreDisjoint(source, source),
      /must not overlap/,
    );
    assert.throws(
      () =>
        assertReleaseBackupPathsAreDisjoint(
          source,
          path.join(source, "nested"),
        ),
      /must not overlap/,
    );
    assert.throws(
      () =>
        assertReleaseBackupPathsAreDisjoint(
          path.join(source, "nested"),
          source,
        ),
      /must not overlap/,
    );
  } finally {
    rmSync(root, { force: true, recursive: true });
  }
});

test("artifact checksums describe the exact directory contents", async () => {
  const { formatChecksumFile, verifyChecksumFile } = (await importReleaseScript(
    "scripts/release-common.mjs",
  )) as {
    formatChecksumFile(files: string[], baseDirectory: string): string;
    verifyChecksumFile(directory: string): number;
  };
  const root = mkdtempSync(path.join(tmpdir(), "formula-forge-checksums-"));
  try {
    writeFileSync(path.join(root, "artifact.txt"), "immutable\n", "utf8");
    writeFileSync(
      path.join(root, "SHA256SUMS.txt"),
      formatChecksumFile(["artifact.txt"], root),
      "utf8",
    );
    assert.equal(verifyChecksumFile(root), 1);

    writeFileSync(path.join(root, "unrecorded.txt"), "extra\n", "utf8");
    assert.throws(() => verifyChecksumFile(root), /exact artifact file set/);
  } finally {
    rmSync(root, { force: true, recursive: true });
  }
});

test("prepared release layout rejects extra top-level entries before tagging", async () => {
  const { verifyPreparedReleaseRecordLayout } = (await importReleaseScript(
    "scripts/release-common.mjs",
  )) as {
    verifyPreparedReleaseRecordLayout(
      context: Record<string, unknown>,
      paths: Record<string, string>,
    ): void;
  };
  const root = mkdtempSync(path.join(tmpdir(), "formula-forge-layout-test-"));
  const artifacts = path.join(root, "artifacts");
  const history = path.join(root, "history");
  mkdirSync(artifacts);
  mkdirSync(history);
  const context = {
    config: {
      artifactDirectoryName: "artifacts",
      historyDirectoryName: "history",
      recordCompleteFile: "RECORD-COMPLETE.json",
    },
  };
  const paths = { version: root };
  try {
    assert.doesNotThrow(() =>
      verifyPreparedReleaseRecordLayout(context, paths),
    );
    writeFileSync(path.join(root, "Thumbs.db"), "unexpected\n");
    assert.throws(
      () => verifyPreparedReleaseRecordLayout(context, paths),
      /unexpected entries/,
    );
  } finally {
    rmSync(root, { force: true, recursive: true });
  }
});

test("tag recovery accepts every exact post-tag publication boundary", async () => {
  const { assertPartialHistoryInventory } = (await importReleaseScript(
    "scripts/release-tag.mjs",
  )) as {
    assertPartialHistoryInventory(options: Record<string, unknown>): void;
  };
  const root = mkdtempSync(path.join(tmpdir(), "formula-forge-tag-recovery-"));
  const history = path.join(root, "history");
  mkdirSync(history);
  const version = "0.1.0-beta.11";
  const context = { version };
  const record = { history };
  try {
    writeFileSync(path.join(history, "001-bundle-prepared.json"), "{}\n");
    assert.doesNotThrow(() =>
      assertPartialHistoryInventory({ context, existingTag: true, record }),
    );
    writeFileSync(path.join(history, `${version}.bundle`), "bundle\n");
    assert.doesNotThrow(() =>
      assertPartialHistoryInventory({ context, existingTag: true, record }),
    );
    writeFileSync(path.join(history, `${version}.bundle.sha256`), "checksum\n");
    assert.doesNotThrow(() =>
      assertPartialHistoryInventory({ context, existingTag: true, record }),
    );
    writeFileSync(path.join(history, "002-tag-created.json"), "{}\n");
    assert.doesNotThrow(() =>
      assertPartialHistoryInventory({ context, existingTag: true, record }),
    );
    writeFileSync(path.join(history, ".part-unexpected"), "partial\n");
    assert.throws(
      () =>
        assertPartialHistoryInventory({ context, existingTag: true, record }),
      /unexpected state/,
    );
  } finally {
    rmSync(root, { force: true, recursive: true });
  }
});

test("completed records reject unbound history and version entries", async () => {
  const release = (await importReleaseScript("scripts/release-common.mjs")) as {
    formatChecksumFile(files: string[], baseDirectory: string): string;
    sha256File(file: string): string;
    verifyCompletedReleaseRecordStructure(
      context: Record<string, unknown>,
      paths: Record<string, string>,
      options?: {
        completion?: Record<string, unknown>;
        verifyGitAnchor?: boolean;
      },
    ): Record<string, unknown>;
  };
  const root = mkdtempSync(path.join(tmpdir(), "formula-forge-record-"));
  const version = "0.1.0-beta.11";
  const versionDirectory = path.join(root, version);
  const artifacts = path.join(versionDirectory, "artifacts");
  const history = path.join(versionDirectory, "history");
  const completeFile = path.join(versionDirectory, "RECORD-COMPLETE.json");
  const commit = "a".repeat(40);
  const tree = "b".repeat(40);
  const candidateID = "candidate-1";
  const xpi = `formula-forge-${version}.xpi`;
  const source = `formula-forge-${version}-source.zip`;
  const report = `formula-forge-${version}-windows-test-report.json`;
  const reportMarkdown = `formula-forge-${version}-windows-test-report.md`;
  const canaryID = "d".repeat(64);
  try {
    mkdirSync(artifacts, { recursive: true });
    mkdirSync(history, { recursive: true });
    writeFileSync(path.join(artifacts, xpi), "xpi\n", "utf8");
    for (const file of [
      "CHANGELOG.md",
      "LICENSE",
      "MODEL_CARD.md",
      "RELEASE_NOTES.md",
      "SOURCE_CODE.md",
      "THIRD_PARTY_NOTICES.md",
      "UPSTREAM.md",
      source,
      reportMarkdown,
    ]) {
      writeFileSync(path.join(artifacts, file), `${file}\n`, "utf8");
    }
    for (const file of [
      "NODE22-VERIFICATION.json",
      "NODE24-VERIFICATION.json",
    ]) {
      writeJson(path.join(artifacts, file), {
        sourceCommit: commit,
        sourceTree: tree,
        credentialCanaryScan: { canaryID },
      });
    }
    const compatibilityReceiptSha256 = release.sha256File(
      path.join(artifacts, "NODE22-VERIFICATION.json"),
    );
    const canonicalReceiptSha256 = release.sha256File(
      path.join(artifacts, "NODE24-VERIFICATION.json"),
    );
    writeJson(path.join(artifacts, "CANDIDATE-MANIFEST.json"), {
      schemaVersion: 1,
      candidateID,
      sourceCommit: commit,
      sourceTree: tree,
      version,
      compatibilityVerification: {
        file: "NODE22-VERIFICATION.json",
        sha256: compatibilityReceiptSha256,
      },
      canonicalVerification: {
        file: "NODE24-VERIFICATION.json",
        sha256: canonicalReceiptSha256,
      },
    });
    const candidateManifestSha256 = release.sha256File(
      path.join(artifacts, "CANDIDATE-MANIFEST.json"),
    );
    writeJson(path.join(artifacts, report), {
      credentialCanaryID: canaryID,
    });
    const reportSha256 = release.sha256File(path.join(artifacts, report));
    writeJson(path.join(artifacts, "RELEASE-MANIFEST.json"), {
      schemaVersion: 1,
      candidate: {
        id: candidateID,
        manifestFile: "CANDIDATE-MANIFEST.json",
        manifestSha256: candidateManifestSha256,
      },
      source: { commit, tree },
      build: {
        compatibilityVerification: {
          file: "NODE22-VERIFICATION.json",
          sha256: compatibilityReceiptSha256,
        },
        canonicalVerification: {
          file: "NODE24-VERIFICATION.json",
          sha256: canonicalReceiptSha256,
        },
      },
      credentialCanaryScan: {
        status: "passed",
        hits: 0,
        canaryID,
        requiredZoteroRootsScanned: 2,
      },
      windowsReport: { file: report, sha256: reportSha256 },
      version,
    });
    const artifactFiles = [
      "CANDIDATE-MANIFEST.json",
      "CHANGELOG.md",
      "LICENSE",
      "MODEL_CARD.md",
      "NODE22-VERIFICATION.json",
      "NODE24-VERIFICATION.json",
      "RELEASE-MANIFEST.json",
      "RELEASE_NOTES.md",
      "SOURCE_CODE.md",
      "THIRD_PARTY_NOTICES.md",
      "UPSTREAM.md",
      report,
      reportMarkdown,
      source,
      xpi,
    ];
    writeFileSync(
      path.join(artifacts, "SHA256SUMS.txt"),
      release.formatChecksumFile(artifactFiles, artifacts),
      "utf8",
    );
    const bundleFile = `${version}.bundle`;
    writeFileSync(path.join(history, bundleFile), "bundle\n", "utf8");
    const bundleSha256 = release.sha256File(path.join(history, bundleFile));
    const bundleChecksumFile = `${bundleFile}.sha256`;
    writeFileSync(
      path.join(history, bundleChecksumFile),
      `${bundleSha256}  ${bundleFile}\n`,
      "utf8",
    );
    const xpiSha256 = release.sha256File(path.join(artifacts, xpi));
    const releaseManifestSha256 = release.sha256File(
      path.join(artifacts, "RELEASE-MANIFEST.json"),
    );
    const checksumFileSha256 = release.sha256File(
      path.join(artifacts, "SHA256SUMS.txt"),
    );
    const tagObject = "c".repeat(40);
    const bundleRefs = [
      `${commit} HEAD`,
      `${commit} refs/heads/main`,
      `${commit} refs/heads/stabilize/${version}`,
      `${tagObject} refs/tags/v${version}`,
    ].sort();
    const recordedAt = "2026-08-28T00:00:00.000Z";
    writeJson(path.join(history, "001-bundle-prepared.json"), {
      schemaVersion: 1,
      sequence: 1,
      event: "bundle-prepared",
      version,
      expectedTag: `v${version}`,
      sourceCommit: commit,
      sourceTree: tree,
      recordedAt,
      releaseManifestSha256,
      checksumFileSha256,
      xpiSha256,
      candidateID,
      candidateManifestFile: "CANDIDATE-MANIFEST.json",
      candidateManifestSha256,
      credentialCanaryScan: {
        status: "passed",
        hits: 0,
        canaryID,
        requiredZoteroRootsScanned: 2,
      },
    });
    writeJson(path.join(history, "002-tag-created.json"), {
      schemaVersion: 1,
      sequence: 2,
      event: "tag-created",
      version,
      tag: `v${version}`,
      tagObject,
      sourceCommit: commit,
      candidateID,
      candidateManifestSha256,
      recordedAt,
      releaseManifestSha256,
      checksumFileSha256,
      xpiSha256,
      windowsReportSha256: reportSha256,
      gitBundleFile: bundleFile,
      gitBundleSha256: bundleSha256,
      gitBundleRefs: bundleRefs,
    });
    const completion = {
      schemaVersion: 1,
      version,
      expectedTag: `v${version}`,
      tagObject,
      sourceCommit: commit,
      sourceTree: tree,
      candidateID,
      candidateManifestSha256,
      completedAt: recordedAt,
      xpiSha256,
      releaseManifestSha256,
      checksumFileSha256,
      windowsReportSha256: reportSha256,
      credentialCanaryScan: {
        status: "passed",
        hits: 0,
        canaryID,
        requiredZoteroRootsScanned: 2,
      },
      gitBundle: {
        file: bundleFile,
        sha256: bundleSha256,
        checksumFile: bundleChecksumFile,
        checksumFileSha256: release.sha256File(
          path.join(history, bundleChecksumFile),
        ),
        refs: bundleRefs,
      },
      history: ["001-bundle-prepared.json", "002-tag-created.json"].map(
        (file) => ({
          file,
          sha256: release.sha256File(path.join(history, file)),
        }),
      ),
    };
    const context = {
      version,
      names: {
        reportJson: report,
        reportMarkdown,
        source,
        tag: `v${version}`,
        xpi,
      },
      config: {
        artifactDirectoryName: "artifacts",
        historyDirectoryName: "history",
        recordCompleteFile: "RECORD-COMPLETE.json",
      },
    };
    const paths = {
      artifacts,
      history,
      complete: completeFile,
      root,
      version: versionDirectory,
    };
    assert.equal(
      release.verifyCompletedReleaseRecordStructure(context, paths, {
        completion,
        verifyGitAnchor: false,
      }).candidateID,
      candidateID,
    );
    assert.equal(existsSync(completeFile), false);
    writeJson(completeFile, completion);
    assert.equal(
      release.verifyCompletedReleaseRecordStructure(context, paths, {
        verifyGitAnchor: false,
      }).candidateID,
      candidateID,
    );

    writeFileSync(path.join(artifacts, "extra.bin"), "extra\n");
    writeFileSync(
      path.join(artifacts, "SHA256SUMS.txt"),
      release.formatChecksumFile([...artifactFiles, "extra.bin"], artifacts),
      "utf8",
    );
    assert.throws(
      () =>
        release.verifyCompletedReleaseRecordStructure(context, paths, {
          verifyGitAnchor: false,
        }),
      /unexpected or missing files/,
    );
    rmSync(path.join(artifacts, "extra.bin"));
    writeFileSync(
      path.join(artifacts, "SHA256SUMS.txt"),
      release.formatChecksumFile(artifactFiles, artifacts),
      "utf8",
    );

    writeFileSync(path.join(history, "unrecorded.txt"), "extra\n", "utf8");
    assert.throws(
      () =>
        release.verifyCompletedReleaseRecordStructure(context, paths, {
          verifyGitAnchor: false,
        }),
      /unrecorded or missing files/,
    );
    rmSync(path.join(history, "unrecorded.txt"));
    writeFileSync(
      path.join(versionDirectory, "unrecorded.txt"),
      "extra\n",
      "utf8",
    );
    assert.throws(
      () =>
        release.verifyCompletedReleaseRecordStructure(context, paths, {
          verifyGitAnchor: false,
        }),
      /unexpected entries/,
    );
  } finally {
    rmSync(root, { force: true, recursive: true });
  }
});

function writeJson(file: string, value: unknown): void {
  writeFileSync(file, `${JSON.stringify(value, null, 2)}\n`, "utf8");
}

function runGit(cwd: string, arguments_: string[], input?: string): string {
  const result = spawnSync("git", arguments_, {
    cwd,
    encoding: "utf8",
    env: {
      ...process.env,
      GIT_CONFIG_COUNT: "1",
      GIT_CONFIG_KEY_0: "safe.directory",
      GIT_CONFIG_VALUE_0: cwd,
    },
    input,
  });
  assert.equal(
    result.status,
    0,
    `git ${arguments_.join(" ")} failed: ${result.stderr}`,
  );
  return result.stdout.trim();
}

function importReleaseScript(file: string): Promise<unknown> {
  return runtimeImport(pathToFileURL(path.resolve(file)).href);
}

// eslint-disable-next-line no-new-func -- keep this import native when esbuild bundles tests.
const runtimeImport = Function("specifier", "return import(specifier);") as (
  specifier: string,
) => Promise<unknown>;
