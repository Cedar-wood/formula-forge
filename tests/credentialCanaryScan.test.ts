import * as assert from "node:assert/strict";
import { spawnSync } from "node:child_process";
import {
  copyFileSync,
  mkdirSync,
  mkdtempSync,
  readFileSync,
  realpathSync,
  rmSync,
  symlinkSync,
  writeFileSync,
} from "node:fs";
import { tmpdir } from "node:os";
import * as path from "node:path";
import test from "node:test";
import { pathToFileURL } from "node:url";

interface CanaryFinding {
  label: string;
  names: string[];
  offset: number;
}

interface CanaryScanResult {
  archiveEntriesScanned: number;
  archivesScanned: number;
  findings: CanaryFinding[];
  gitBlobsScanned: number;
  hits: number;
  status: "failed" | "passed";
  canaryID: string;
}

test("credential canary evidence hashes identity and redacts labels", async () => {
  const { scanCredentialCanary } = (await importReleaseScript(
    "scripts/credential-canary-scan.mjs",
  )) as CanaryModule;
  const canary = "ff-label-canary-20260828-secret";
  const root = mkdtempSync(path.join(tmpdir(), "formula-forge-label-test-"));
  try {
    const file = path.join(root, `${canary}.log`);
    writeFileSync(file, canary, "utf8");
    const result = scanCredentialCanary({
      canary,
      failOnHit: false,
      includeGitRefs: false,
      includeWorkspace: false,
      roots: [root],
    });
    assert.match(result.canaryID, /^[a-f0-9]{64}$/u);
    assert.equal(result.findings[0].label.includes(canary), false);
    assert.match(result.findings[0].label, /REDACTED-CANARY/);
  } finally {
    rmSync(root, { force: true, recursive: true });
  }
});

test("credential canary scanner follows root and nested directory links", async () => {
  const { scanCredentialCanary } = (await importReleaseScript(
    "scripts/credential-canary-scan.mjs",
  )) as CanaryModule;
  const canary = "ff-junction-canary-20260828-secret";
  const root = mkdtempSync(path.join(tmpdir(), "formula-forge-link-test-"));
  try {
    const rootTarget = path.join(root, "root-target");
    const nestedTarget = path.join(root, "nested-target");
    const container = path.join(root, "container");
    mkdirSync(rootTarget);
    mkdirSync(nestedTarget);
    mkdirSync(container);
    writeFileSync(path.join(rootTarget, "root.txt"), canary, "utf8");
    writeFileSync(path.join(nestedTarget, "nested.txt"), canary, "utf8");
    const rootLink = path.join(root, "root-link");
    symlinkSync(rootTarget, rootLink, "junction");
    symlinkSync(nestedTarget, path.join(container, "nested-link"), "junction");

    for (const scanRoot of [rootLink, container]) {
      const result = scanCredentialCanary({
        canary,
        failOnHit: false,
        includeGitRefs: false,
        includeWorkspace: false,
        roots: [scanRoot],
      });
      assert.equal(result.status, "failed");
      assert.ok(result.hits > 0);
    }
  } finally {
    rmSync(root, { force: true, recursive: true });
  }
});

test("credential canary scanner redacts canary-bearing parser error paths", async () => {
  const { scanCredentialCanary } = (await importReleaseScript(
    "scripts/credential-canary-scan.mjs",
  )) as CanaryModule;
  const canary = "ff-error-path-canary-20260828";
  const root = mkdtempSync(path.join(tmpdir(), "formula-forge-error-test-"));
  try {
    writeFileSync(
      path.join(root, `${canary}.zip`),
      Buffer.from("PK\u0003\u0004broken", "binary"),
    );
    assert.throws(
      () =>
        scanCredentialCanary({
          canary,
          includeGitRefs: false,
          includeWorkspace: false,
          roots: [root],
        }),
      (error: unknown) => {
        assert.ok(error instanceof Error);
        assert.equal(error.message.includes(canary), false);
        assert.match(error.message, /REDACTED-CANARY/);
        assert.equal(error.stack?.includes(canary), false);
        return true;
      },
    );
  } finally {
    rmSync(root, { force: true, recursive: true });
  }
});

interface CanaryModule {
  canSkipEmptyRuntimeLock(
    error: { code?: string },
    target: string,
    size: number,
  ): boolean;
  getRequiredZoteroCanaryRoots(): string[];
  scanCredentialCanary(options: {
    canary: string;
    failOnHit?: boolean;
    includeAllGitObjects?: boolean;
    includeGitRefs?: boolean;
    includeWorkspace?: boolean;
    repositoryRoot?: string;
    roots?: string[];
  }): CanaryScanResult;
}

test("canary scans skip only known empty runtime lock files", async () => {
  const { canSkipEmptyRuntimeLock } = (await importReleaseScript(
    "scripts/credential-canary-scan.mjs",
  )) as CanaryModule;
  assert.equal(
    canSkipEmptyRuntimeLock({ code: "EBUSY" }, "C:\\profile\\parent.lock", 0),
    true,
  );
  assert.equal(
    canSkipEmptyRuntimeLock({ code: "EBUSY" }, "C:\\profile\\prefs.js", 0),
    false,
  );
  assert.equal(
    canSkipEmptyRuntimeLock({ code: "EBUSY" }, "C:\\profile\\parent.lock", 1),
    false,
  );
  assert.equal(
    canSkipEmptyRuntimeLock({ code: "ENOENT" }, "C:\\profile\\parent.lock", 0),
    false,
  );
});

test("formal canary roots require distinct existing Zotero directories", async () => {
  const { getRequiredZoteroCanaryRoots } = (await importReleaseScript(
    "scripts/credential-canary-scan.mjs",
  )) as CanaryModule;
  const root = mkdtempSync(path.join(tmpdir(), "formula-forge-roots-test-"));
  const profile = path.join(root, "profile");
  const data = path.join(root, "data");
  mkdirSync(profile);
  mkdirSync(data);
  const profileVariable = "FORMULA_FORGE_ZOTERO_PROFILE_ROOT";
  const dataVariable = "FORMULA_FORGE_ZOTERO_DATA_ROOT";
  const previousProfile = process.env[profileVariable];
  const previousData = process.env[dataVariable];
  try {
    delete process.env[profileVariable];
    delete process.env[dataVariable];
    assert.throws(() => getRequiredZoteroCanaryRoots(), /PROFILE_ROOT/);
    process.env[profileVariable] = profile;
    process.env[dataVariable] = data;
    assert.deepEqual(getRequiredZoteroCanaryRoots(), [
      realpathSync.native(profile),
      realpathSync.native(data),
    ]);
    process.env[dataVariable] = profile;
    assert.throws(() => getRequiredZoteroCanaryRoots(), /distinct/);
  } finally {
    if (previousProfile === undefined) delete process.env[profileVariable];
    else process.env[profileVariable] = previousProfile;
    if (previousData === undefined) delete process.env[dataVariable];
    else process.env[dataVariable] = previousData;
    rmSync(root, { force: true, recursive: true });
  }
});

interface ZipModule {
  createDeterministicZip(options: {
    epochSeconds: number;
    outputFile: string;
    sourceDirectory: string;
  }): void;
}

test("credential canary scanner covers raw, JSON-escaped, Base64, and archives", async () => {
  const { scanCredentialCanary } = (await importReleaseScript(
    "scripts/credential-canary-scan.mjs",
  )) as CanaryModule;
  const { createDeterministicZip } = (await importReleaseScript(
    "scripts/deterministic-zip.mjs",
  )) as ZipModule;
  const canary = ["ff", "credential", 'line\nquote"', "20260828"].join("-");
  const root = mkdtempSync(path.join(tmpdir(), "formula-forge-canary-test-"));
  try {
    const prefs = path.join(root, "prefs");
    const logs = path.join(root, "logs");
    const results = path.join(root, "results", "formula-cases");
    const diagnostics = path.join(root, "diagnostics");
    const recycleV2Payload = path.join(
      root,
      "zotero-data",
      "formula-forge",
      "recycle",
      "result-operation-v2",
      "payload-v2",
      "groups",
      "1",
      "ATTACHMENT",
      "formula-1",
    );
    for (const directory of [
      prefs,
      logs,
      results,
      diagnostics,
      recycleV2Payload,
    ]) {
      mkdirSync(directory, { recursive: true });
    }
    writeFileSync(path.join(prefs, "prefs.js"), canary, "utf8");
    writeFileSync(
      path.join(logs, "provider.log"),
      JSON.stringify({ credential: canary }),
      "utf8",
    );
    writeFileSync(
      path.join(results, "case.json"),
      Buffer.from(canary, "utf8").toString("base64"),
      "utf8",
    );
    writeFileSync(path.join(diagnostics, "report.json"), "redacted", "utf8");
    writeFileSync(
      path.join(recycleV2Payload, "formula-case.json"),
      JSON.stringify({ providerCredential: canary }),
      "utf8",
    );

    const archiveSource = path.join(root, "archive-source");
    mkdirSync(path.join(archiveSource, "cases"), { recursive: true });
    writeFileSync(
      path.join(archiveSource, "cases", "result.json"),
      Buffer.from(canary, "utf8").toString("base64"),
      "utf8",
    );
    const candidate = path.join(
      root,
      ".candidates",
      "0.1.0-beta.12",
      "candidate-1",
    );
    mkdirSync(candidate, { recursive: true });
    const galleryZip = path.join(root, "gallery-results.zip");
    createDeterministicZip({
      epochSeconds: 1_700_000_000,
      outputFile: galleryZip,
      sourceDirectory: archiveSource,
    });
    copyFileSync(galleryZip, path.join(root, "portable-case.zfig"));
    copyFileSync(
      galleryZip,
      path.join(candidate, "formula-forge-0.1.0-beta.12.xpi"),
    );
    copyFileSync(
      galleryZip,
      path.join(candidate, "formula-forge-0.1.0-beta.12-source.zip"),
    );

    const result = scanCredentialCanary({
      canary,
      failOnHit: false,
      includeGitRefs: false,
      includeWorkspace: false,
      roots: [root],
    });
    assert.equal(result.status, "failed");
    assert.ok(result.hits >= 8);
    assert.equal(result.archivesScanned, 4);
    assert.equal(result.archiveEntriesScanned, 4);
    assert.ok(result.findings.some(({ names }) => names.includes("raw-utf8")));
    assert.ok(
      result.findings.some(({ names }) => names.includes("json-escaped-utf8")),
    );
    assert.ok(result.findings.some(({ names }) => names.includes("base64")));
    assert.ok(
      result.findings.some(({ label }) =>
        label.includes("gallery-results.zip!/cases/result.json"),
      ),
    );
    assert.ok(
      result.findings.some(({ label }) =>
        label.includes(
          "formula-forge/recycle/result-operation-v2/payload-v2/groups/1/ATTACHMENT/formula-1/formula-case.json",
        ),
      ),
    );
    assert.ok(
      result.findings.some(({ label }) =>
        label.includes("formula-forge-0.1.0-beta.12.xpi!/cases/result.json"),
      ),
    );
    assert.ok(
      result.findings.some(({ label }) =>
        label.includes(
          "formula-forge-0.1.0-beta.12-source.zip!/cases/result.json",
        ),
      ),
    );
    assert.throws(
      () =>
        scanCredentialCanary({
          canary,
          includeGitRefs: false,
          includeWorkspace: false,
          roots: [root],
        }),
      (error: unknown) => {
        assert.ok(error instanceof Error);
        assert.match(error.message, /canary scan found/i);
        assert.equal(error.message.includes(canary), false);
        return true;
      },
    );
  } finally {
    rmSync(root, { force: true, recursive: true });
  }
});

test("credential canary scanner checks all objects restored from a release Git bundle", async () => {
  const { scanCredentialCanary } = (await importReleaseScript(
    "scripts/credential-canary-scan.mjs",
  )) as CanaryModule;
  const canary = "ff-release-bundle-canary-20260829-secret";
  const root = mkdtempSync(path.join(tmpdir(), "formula-forge-bundle-canary-"));
  const repository = path.join(root, "repository");
  const bundle = path.join(root, "formula-forge-test.bundle");
  const restored = path.join(root, "restored");
  try {
    mkdirSync(repository);
    runGit(repository, ["init", "--quiet"]);
    runGit(repository, ["config", "user.name", "Formula Forge Test"]);
    runGit(repository, ["config", "user.email", "test@formula-forge.invalid"]);
    const payload = path.join(
      repository,
      "formula-forge",
      "recycle",
      "operation",
      "payload-v2",
      "formula-case.json",
    );
    mkdirSync(path.dirname(payload), { recursive: true });
    writeFileSync(payload, JSON.stringify({ credential: canary }), "utf8");
    runGit(repository, ["add", "."]);
    runGit(repository, ["commit", "--quiet", "-m", "bundle fixture"]);
    runGit(repository, ["bundle", "create", bundle, "--all"]);
    runGit(root, ["clone", "--quiet", "--no-checkout", bundle, restored]);

    const result = scanCredentialCanary({
      canary,
      failOnHit: false,
      includeAllGitObjects: true,
      includeGitRefs: true,
      includeWorkspace: false,
      repositoryRoot: restored,
    });
    assert.equal(result.status, "failed");
    assert.ok(result.hits > 0);
    assert.ok(
      result.findings.some(({ label }) => label.includes("formula-case.json")),
    );

    const tagger = readFileSync("scripts/release-tag.mjs", "utf8");
    assert.match(
      tagger,
      /restoredCanaryScan\s*=\s*scanCredentialCanary\([\s\S]*includeAllGitObjects:\s*true[\s\S]*repositoryRoot:\s*restored/,
    );
  } finally {
    rmSync(root, { force: true, recursive: true });
  }
});

test("credential canary scanner inspects unique blobs reachable from all local refs", async () => {
  const { scanCredentialCanary } = (await importReleaseScript(
    "scripts/credential-canary-scan.mjs",
  )) as CanaryModule;
  const canary = ["ff", "historical", "git", "canary", "20260828"].join("-");
  const repository = mkdtempSync(
    path.join(tmpdir(), "formula-forge-canary-git-test-"),
  );
  try {
    runGit(repository, ["init", "--quiet"]);
    runGit(repository, ["config", "user.name", "Formula Forge Test"]);
    runGit(repository, ["config", "user.email", "test@formula-forge.invalid"]);
    writeFileSync(path.join(repository, "current.txt"), "safe\n", "utf8");
    runGit(repository, ["add", "current.txt"]);
    runGit(repository, ["commit", "--quiet", "-m", "safe root"]);
    writeFileSync(path.join(repository, "historical.txt"), canary, "utf8");
    runGit(repository, ["add", "historical.txt"]);
    runGit(repository, ["commit", "--quiet", "-m", "historical canary"]);
    runGit(repository, ["tag", "retained-history"]);
    rmSync(path.join(repository, "historical.txt"));
    runGit(repository, ["add", "historical.txt"]);
    runGit(repository, ["commit", "--quiet", "-m", "remove working copy"]);

    const result = scanCredentialCanary({
      canary,
      failOnHit: false,
      includeGitRefs: true,
      includeWorkspace: false,
      repositoryRoot: repository,
    });
    assert.ok(result.hits > 0);
    assert.equal(result.status, "failed");
    // The three commits contain two unique file blobs: the safe file and the
    // historical canary. Commit/tree objects are intentionally not scanned as
    // credential-bearing payloads.
    assert.equal(result.gitBlobsScanned, 2);
    assert.ok(
      result.findings.some(({ label }) => label.includes("historical.txt")),
    );
  } finally {
    rmSync(repository, { force: true, recursive: true });
  }
});

function importReleaseScript(file: string): Promise<unknown> {
  return runtimeImport(pathToFileURL(path.resolve(file)).href);
}

// eslint-disable-next-line no-new-func -- keep this import native when esbuild bundles tests.
const runtimeImport = Function("specifier", "return import(specifier);") as (
  specifier: string,
) => Promise<unknown>;

function runGit(repository: string, arguments_: string[]): void {
  const result = spawnSync("git", arguments_, {
    cwd: repository,
    encoding: "utf8",
  });
  assert.equal(
    result.status,
    0,
    `git ${arguments_.join(" ")} failed: ${result.stderr}`,
  );
}
