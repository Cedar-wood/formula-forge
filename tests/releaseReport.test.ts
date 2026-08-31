import * as assert from "node:assert/strict";
import * as path from "node:path";
import test from "node:test";
import { pathToFileURL } from "node:url";

test("Windows release report binds the XPI and requires completed gates", async () => {
  const {
    renderWindowsReportMarkdown,
    validateWindowsReport,
    WINDOWS_REPORT_CHECK_IDS,
  } = (await importReleaseScript("scripts/release-report.mjs")) as {
    renderWindowsReportMarkdown(report: Record<string, unknown>): string;
    validateWindowsReport(
      report: Record<string, unknown>,
      options: Record<string, unknown>,
    ): Record<string, unknown>;
    WINDOWS_REPORT_CHECK_IDS: readonly string[];
  };
  const context = {
    version: "0.1.0-beta.11",
    names: {
      reportJson: "formula-forge-0.1.0-beta.11-windows-test-report.json",
      tag: "v0.1.0-beta.11",
      xpi: "formula-forge-0.1.0-beta.11.xpi",
    },
    spec: {
      latestZoteroVersion: "10.0.1",
      minimumZoteroVersion: "10.0",
      requiredWindowsMatrixRuns: 1,
      releaseCriteria: {
        p0Open: 0,
        p1RegressionsOpen: 0,
        credentialCanaryHits: 0,
        dataLossObserved: false,
        approvalRollbackObserved: false,
        permanentlyStuckTasksObserved: false,
      },
    },
  };
  const git = { commit: "a".repeat(40), tree: "b".repeat(40) };
  const report = {
    schemaVersion: 1,
    candidateID: "candidate-1",
    version: context.version,
    expectedTag: context.names.tag,
    sourceCommit: git.commit,
    sourceTree: git.tree,
    xpiFile: context.names.xpi,
    xpiSha256: "c".repeat(64),
    createdAt: "2026-08-28T00:00:00.000Z",
    matrixRun: 1,
    completedAt: "2026-08-29T00:00:00.000Z",
    tester: "Release tester",
    verdict: "pass",
    p0Open: 0,
    p1RegressionsOpen: 0,
    credentialCanaryHits: 0,
    credentialCanaryID: "a".repeat(64),
    credentialCanaryEvidence: "credential-canary-scan.json sha256:deadbeef",
    dataLossObserved: false,
    approvalRollbackObserved: false,
    permanentlyStuckTasksObserved: false,
    environments: [
      environment("Windows 10", "minimum-10.0", "10.0", git, "c".repeat(64)),
      environment("Windows 10", "latest-10.0.x", "10.0.1", git, "c".repeat(64)),
      environment("Windows 11", "minimum-10.0", "10.0", git, "c".repeat(64)),
      environment("Windows 11", "latest-10.0.x", "10.0.1", git, "c".repeat(64)),
    ],
    checks: WINDOWS_REPORT_CHECK_IDS.map((id) => ({
      id,
      status: "pass",
      evidence: `${id}.md`,
    })),
  };
  assert.equal(
    validateWindowsReport(report, {
      canaryID: report.credentialCanaryID,
      context,
      git,
      xpiSha256: report.xpiSha256,
    }),
    report,
  );
  const markdown = renderWindowsReportMarkdown(report);
  assert.match(markdown, /Windows test report/);
  assert.match(markdown, new RegExp(report.xpiSha256));

  assert.throws(
    () =>
      validateWindowsReport(
        { ...report, credentialCanaryHits: 1 },
        { context, git, xpiSha256: report.xpiSha256 },
      ),
    /credentialCanaryHits/,
  );
  assert.throws(
    () =>
      validateWindowsReport(report, {
        canaryID: "f".repeat(64),
        context,
        git,
        xpiSha256: report.xpiSha256,
      }),
    /credential canary ID/,
  );
  assert.throws(
    () =>
      validateWindowsReport(
        { ...report, checks: report.checks.slice(0, -1) },
        { context, git, xpiSha256: report.xpiSha256 },
      ),
    /exact required checks/,
  );
  assert.throws(
    () =>
      validateWindowsReport(
        {
          ...report,
          environments: report.environments.map((entry) =>
            entry.zoteroTrack === "latest-10.0.x"
              ? { ...entry, zoteroVersion: "10.0.0" }
              : entry,
          ),
        },
        { context, git, xpiSha256: report.xpiSha256 },
      ),
    /Every Windows environment/,
  );
  assert.throws(
    () =>
      validateWindowsReport(
        {
          ...report,
          environments: report.environments.map((entry) =>
            entry.zoteroTrack === "minimum-10.0"
              ? { ...entry, zoteroVersion: "10.0.0" }
              : entry,
          ),
        },
        { context, git, xpiSha256: report.xpiSha256 },
      ),
    /Every Windows environment/,
  );
});

test("beta-minimum report accepts one pinned platform and preserves deferred claims", async () => {
  const {
    BETA_MINIMUM_WINDOWS_CHECK_IDS,
    renderWindowsReportMarkdown,
    validateWindowsReport,
  } = (await importReleaseScript("scripts/release-report.mjs")) as {
    BETA_MINIMUM_WINDOWS_CHECK_IDS: readonly string[];
    renderWindowsReportMarkdown(report: Record<string, unknown>): string;
    validateWindowsReport(
      report: Record<string, unknown>,
      options: Record<string, unknown>,
    ): Record<string, unknown>;
  };
  const deferredCompatibilityClaims = [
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
  ];
  const context = {
    version: "0.1.0-beta.12",
    names: {
      tag: "v0.1.0-beta.12",
      xpi: "formula-forge-0.1.0-beta.12.xpi",
    },
    windowsReportProfile: "beta-minimum-single-platform-v1",
    spec: {
      windowsReportProfile: "beta-minimum-single-platform-v1",
      supportedPlatforms: ["windows-11-x64"],
      zoteroMatrix: ["10.0.1"],
      betaMinimumTarget: {
        osVersion: "Windows 11",
        osBuild: "26200",
        architecture: "x64",
        zoteroVersion: "10.0.1",
      },
      deferredCompatibilityClaims,
      requiredWindowsMatrixRuns: 1,
      releaseCriteria: {
        p0Open: 0,
        p1RegressionsOpen: 0,
        credentialCanaryHits: 0,
        dataLossObserved: false,
        approvalRollbackObserved: false,
        permanentlyStuckTasksObserved: false,
      },
    },
  };
  const git = { commit: "d".repeat(40), tree: "e".repeat(40) };
  const xpiSha256 = "f".repeat(64);
  const report = {
    schemaVersion: 2,
    releaseGateProfile: "beta-minimum-single-platform-v1",
    candidateID: "candidate-5",
    version: context.version,
    expectedTag: context.names.tag,
    sourceCommit: git.commit,
    sourceTree: git.tree,
    xpiFile: context.names.xpi,
    xpiSha256,
    createdAt: "2026-08-30T00:00:00.000Z",
    matrixRun: 1,
    completedAt: "2026-08-31T00:00:00.000Z",
    tester: "Local maintainer",
    verdict: "pass",
    p0Open: 0,
    p1RegressionsOpen: 0,
    credentialCanaryHits: 0,
    credentialCanaryID: "1".repeat(64),
    credentialCanaryEvidence: "canary-scan.json sha256:abc",
    dataLossObserved: false,
    approvalRollbackObserved: false,
    permanentlyStuckTasksObserved: false,
    environments: [
      {
        osVersion: "Windows 11",
        osBuild: "26200.6584",
        architecture: "x64",
        zoteroTrack: "pinned-beta-minimum",
        zoteroVersion: "10.0.1",
        hardware: "isolated VMware x64 guest",
        sourceCommit: git.commit,
        sourceTree: git.tree,
        xpiSha256,
        status: "pass",
        evidence: "win11-zotero-10.0.1.json",
      },
    ],
    checks: BETA_MINIMUM_WINDOWS_CHECK_IDS.map((id) => ({
      id,
      status: "pass",
      evidence: `${id}.json`,
    })),
    deferredCompatibilityClaims,
  };
  assert.equal(
    validateWindowsReport(report, {
      canaryID: report.credentialCanaryID,
      context,
      git,
      xpiSha256,
    }),
    report,
  );
  assert.match(
    renderWindowsReportMarkdown(report),
    /beta-minimum-single-platform-v1/,
  );
  assert.throws(
    () =>
      validateWindowsReport(
        {
          ...report,
          environments: [
            { ...report.environments[0], osVersion: "Windows 10" },
          ],
        },
        { context, git, xpiSha256 },
      ),
    /pinned Windows 11 build/,
  );
  assert.throws(
    () =>
      validateWindowsReport(
        { ...report, deferredCompatibilityClaims: [] },
        { context, git, xpiSha256 },
      ),
    /deferred compatibility claims/,
  );
});

function importReleaseScript(file: string): Promise<unknown> {
  return runtimeImport(pathToFileURL(path.resolve(file)).href);
}

// eslint-disable-next-line no-new-func -- keep this import native when esbuild bundles tests.
const runtimeImport = Function("specifier", "return import(specifier);") as (
  specifier: string,
) => Promise<unknown>;

function environment(
  osVersion: "Windows 10" | "Windows 11",
  zoteroTrack: "latest-10.0.x" | "minimum-10.0",
  zoteroVersion: string,
  git: { commit: string; tree: string },
  xpiSha256: string,
) {
  return {
    osVersion,
    osBuild: osVersion === "Windows 10" ? "19045.9999" : "26100.9999",
    architecture: "x64",
    zoteroTrack,
    zoteroVersion,
    hardware: "physical x64 test workstation",
    sourceCommit: git.commit,
    sourceTree: git.tree,
    xpiSha256,
    status: "pass",
    evidence: `${osVersion}-${zoteroTrack}.md`,
  };
}
