export const WINDOWS_FULL_MATRIX_PROFILE = "windows-full-matrix-v1";
export const BETA_MINIMUM_WINDOWS_PROFILE = "beta-minimum-single-platform-v1";

// Older release specs omit an explicit profile and remain on this full matrix.
export const WINDOWS_REPORT_CHECK_IDS = Object.freeze([
  "installation-and-lifecycle",
  "reader-20-open-close-cycles",
  "analysis-cancel-reanalysis-10-cycles",
  "gallery-review-overlap",
  "migration-and-filesystem-faults",
  "large-library-and-display-scaling",
  "credential-restart-and-canary",
]);

export const BETA_MINIMUM_WINDOWS_CHECK_IDS = Object.freeze([
  "installation-enable-restart-uninstall-reinstall",
  "core-functional-smoke",
  "complete-user-flow",
  "credential-canary-zero",
  "single-windows-platform-pass",
]);

export function validateWindowsReport(
  report,
  { canaryID, context, git, xpiSha256 },
) {
  const profile =
    context.windowsReportProfile ??
    context.spec.windowsReportProfile ??
    WINDOWS_FULL_MATRIX_PROFILE;
  if (
    profile !== WINDOWS_FULL_MATRIX_PROFILE &&
    profile !== BETA_MINIMUM_WINDOWS_PROFILE
  ) {
    throw new Error(`Unsupported Windows report profile ${String(profile)}`);
  }
  assertEqual(
    report.schemaVersion,
    profile === BETA_MINIMUM_WINDOWS_PROFILE ? 2 : 1,
    "report schema",
  );
  if (profile === BETA_MINIMUM_WINDOWS_PROFILE) {
    assertEqual(report.releaseGateProfile, profile, "report gate profile");
  }
  validateCommonReport(report, { canaryID, context, git, xpiSha256 });
  if (profile === BETA_MINIMUM_WINDOWS_PROFILE) {
    validateBetaMinimumReport(report, { context, git, xpiSha256 });
  } else {
    validateFullMatrixReport(report, { context, git, xpiSha256 });
  }
  return report;
}

function validateCommonReport(report, { canaryID, context, git, xpiSha256 }) {
  assertEqual(report.version, context.version, "report version");
  assertEqual(report.expectedTag, context.names.tag, "report tag");
  assertEqual(report.sourceCommit, git.commit, "report source commit");
  assertEqual(report.sourceTree, git.tree, "report source tree");
  if (!/^candidate-[1-9]\d*$/u.test(report.candidateID ?? "")) {
    throw new Error("Windows report requires a valid candidate ID");
  }
  assertEqual(report.xpiFile, context.names.xpi, "report XPI file");
  assertEqual(report.xpiSha256, xpiSha256, "report XPI hash");
  assertEqual(
    context.spec.requiredWindowsMatrixRuns,
    1,
    "version-spec Windows matrix runs",
  );
  assertEqual(report.matrixRun, 1, "report Windows matrix run");
  assertEqual(report.verdict, "pass", "report verdict");
  if (
    typeof report.completedAt !== "string" ||
    !Number.isFinite(Date.parse(report.completedAt))
  ) {
    throw new Error("Windows report requires a valid completedAt timestamp");
  }
  if (typeof report.tester !== "string" || report.tester.trim().length < 1) {
    throw new Error("Windows report requires a tester");
  }
  for (const [field, expected] of Object.entries(
    context.spec.releaseCriteria,
  )) {
    assertEqual(report[field], expected, `report ${field}`);
  }
  if (!/^[a-f0-9]{64}$/u.test(report.credentialCanaryID ?? "")) {
    throw new Error("Windows report requires a credential canary ID");
  }
  if (canaryID !== undefined) {
    assertEqual(
      report.credentialCanaryID,
      canaryID,
      "report credential canary ID",
    );
  }
  if (
    typeof report.credentialCanaryEvidence !== "string" ||
    report.credentialCanaryEvidence.trim().length < 1
  ) {
    throw new Error("Windows report requires credential canary scan evidence");
  }
}

function validateFullMatrixReport(report, { context, git, xpiSha256 }) {
  if (!Array.isArray(report.environments) || report.environments.length !== 4) {
    throw new Error(
      "Windows full-matrix report requires exactly four OS/Zotero environments",
    );
  }
  const requiredEnvironments = new Set([
    "Windows 10|minimum-10.0",
    "Windows 10|latest-10.0.x",
    "Windows 11|minimum-10.0",
    "Windows 11|latest-10.0.x",
  ]);
  for (const environment of report.environments) {
    if (
      !["Windows 10", "Windows 11"].includes(environment.osVersion) ||
      typeof environment.osBuild !== "string" ||
      environment.osBuild.trim().length < 1 ||
      environment.architecture !== "x64" ||
      !["minimum-10.0", "latest-10.0.x"].includes(environment.zoteroTrack) ||
      typeof environment.zoteroVersion !== "string" ||
      !/^10\.0(?:\.\d+)?$/u.test(environment.zoteroVersion) ||
      (environment.zoteroTrack === "minimum-10.0" &&
        environment.zoteroVersion !== context.spec.minimumZoteroVersion) ||
      (environment.zoteroTrack === "latest-10.0.x" &&
        environment.zoteroVersion !== context.spec.latestZoteroVersion) ||
      !isBoundPassingEnvironment(environment, { git, xpiSha256 })
    ) {
      throw new Error(
        "Every Windows environment must bind an OS build, x64 hardware, exact Zotero patch, source, XPI, pass status, and evidence",
      );
    }
    const key = `${environment.osVersion}|${environment.zoteroTrack}`;
    if (!requiredEnvironments.delete(key)) {
      throw new Error(
        `Windows report has a duplicate or unexpected environment ${key}`,
      );
    }
  }
  if (requiredEnvironments.size > 0) {
    throw new Error(
      `Windows report is missing environments: ${[...requiredEnvironments].join(", ")}`,
    );
  }
  validateChecks(report.checks, WINDOWS_REPORT_CHECK_IDS);
}

function validateBetaMinimumReport(report, { context, git, xpiSha256 }) {
  const target = context.spec.betaMinimumTarget;
  if (
    !target ||
    target.osVersion !== "Windows 11" ||
    target.architecture !== "x64" ||
    target.osBuild !== "26200" ||
    target.zoteroVersion !== "10.0.1"
  ) {
    throw new Error(
      "Beta-minimum spec must pin Windows 11 x64 build 26200 and Zotero 10.0.1",
    );
  }
  assertEqual(
    JSON.stringify(context.spec.supportedPlatforms),
    JSON.stringify(["windows-11-x64"]),
    "beta-minimum claimed platforms",
  );
  assertEqual(
    JSON.stringify(context.spec.zoteroMatrix),
    JSON.stringify([target.zoteroVersion]),
    "beta-minimum claimed Zotero versions",
  );
  if (!Array.isArray(report.environments) || report.environments.length !== 1) {
    throw new Error(
      "Beta-minimum Windows report requires exactly one verified environment",
    );
  }
  const environment = report.environments[0];
  if (
    environment.osVersion !== target.osVersion ||
    typeof environment.osBuild !== "string" ||
    !new RegExp(`^${target.osBuild}(?:\\.\\d+)*$`, "u").test(
      environment.osBuild,
    ) ||
    environment.architecture !== target.architecture ||
    environment.zoteroTrack !== "pinned-beta-minimum" ||
    environment.zoteroVersion !== target.zoteroVersion ||
    !isBoundPassingEnvironment(environment, { git, xpiSha256 })
  ) {
    throw new Error(
      "Beta-minimum environment must bind the pinned Windows 11 build, Zotero 10.0.1, source, XPI, pass status, and evidence",
    );
  }
  validateChecks(report.checks, BETA_MINIMUM_WINDOWS_CHECK_IDS);

  const deferred = context.spec.deferredCompatibilityClaims;
  if (
    !Array.isArray(deferred) ||
    deferred.length < 1 ||
    deferred.some(
      (claim) =>
        typeof claim.id !== "string" ||
        claim.id.length < 1 ||
        claim.status !== "deferred-to-rc" ||
        claim.claimed !== false,
    )
  ) {
    throw new Error(
      "Beta-minimum spec must explicitly defer every unverified compatibility claim",
    );
  }
  assertEqual(
    JSON.stringify(report.deferredCompatibilityClaims),
    JSON.stringify(deferred),
    "beta-minimum deferred compatibility claims",
  );
}

function isBoundPassingEnvironment(environment, { git, xpiSha256 }) {
  return (
    typeof environment.hardware === "string" &&
    environment.hardware.trim().length > 0 &&
    environment.sourceCommit === git.commit &&
    environment.sourceTree === git.tree &&
    environment.xpiSha256 === xpiSha256 &&
    environment.status === "pass" &&
    typeof environment.evidence === "string" &&
    environment.evidence.trim().length > 0
  );
}

function validateChecks(checks, requiredCheckIDs) {
  if (!Array.isArray(checks) || checks.length !== requiredCheckIDs.length) {
    throw new Error(
      "Windows report does not contain the exact required checks",
    );
  }
  const missingChecks = new Set(requiredCheckIDs);
  for (const check of checks) {
    if (
      typeof check.id !== "string" ||
      !missingChecks.delete(check.id) ||
      check.status !== "pass" ||
      typeof check.evidence !== "string" ||
      check.evidence.trim().length < 1
    ) {
      throw new Error(
        `Windows report check ${check.id ?? "unknown"} is incomplete`,
      );
    }
  }
  if (missingChecks.size > 0) {
    throw new Error(
      `Windows report is missing checks: ${[...missingChecks].join(", ")}`,
    );
  }
}

export function renderWindowsReportMarkdown(report) {
  const profileLine = report.releaseGateProfile
    ? [`- Release gate profile: \`${report.releaseGateProfile}\``]
    : [];
  const deferredLines = Array.isArray(report.deferredCompatibilityClaims)
    ? [
        "",
        "## Deferred compatibility claims",
        "",
        "| Scope | Status | Claimed |",
        "| --- | --- | --- |",
        ...report.deferredCompatibilityClaims.map(
          ({ claimed, id, status }) =>
            `| ${escapeTable(id)} | ${escapeTable(status)} | ${escapeTable(claimed)} |`,
        ),
      ]
    : [];
  const lines = [
    `# Formula Forge ${report.version} Windows test report`,
    "",
    `- Expected tag: \`${report.expectedTag}\``,
    `- Candidate: \`${report.candidateID}\``,
    ...profileLine,
    `- Source commit: \`${report.sourceCommit}\``,
    `- XPI: \`${report.xpiFile}\``,
    `- XPI SHA-256: \`${report.xpiSha256}\``,
    `- Tester: ${report.tester}`,
    `- Completed: ${report.completedAt}`,
    `- Verdict: **${report.verdict}**`,
    "",
    "## Release criteria",
    "",
    `- Open P0: ${report.p0Open}`,
    `- Open P1 regressions: ${report.p1RegressionsOpen}`,
    `- Credential canary hits: ${report.credentialCanaryHits}`,
    `- Credential canary ID: \`${report.credentialCanaryID}\``,
    `- Credential canary evidence: ${report.credentialCanaryEvidence}`,
    `- Data loss observed: ${report.dataLossObserved}`,
    `- Approval rollback observed: ${report.approvalRollbackObserved}`,
    `- Permanently stuck tasks observed: ${report.permanentlyStuckTasksObserved}`,
    "",
    "## Environments",
    "",
    "| OS/build | Architecture | Zotero track/version | Hardware | Status | Evidence |",
    "| --- | --- | --- | --- | --- | --- |",
    ...report.environments.map(
      ({
        architecture,
        evidence,
        hardware,
        osBuild,
        osVersion,
        status,
        zoteroTrack,
        zoteroVersion,
      }) =>
        `| ${escapeTable(`${osVersion} / ${osBuild}`)} | ${escapeTable(architecture)} | ${escapeTable(`${zoteroTrack} / ${zoteroVersion}`)} | ${escapeTable(hardware)} | ${escapeTable(status)} | ${escapeTable(evidence)} |`,
    ),
    "",
    "## Checks",
    "",
    "| Check | Status | Evidence |",
    "| --- | --- | --- |",
    ...report.checks.map(
      ({ evidence, id, status }) =>
        `| ${escapeTable(id)} | ${escapeTable(status)} | ${escapeTable(evidence)} |`,
    ),
    ...deferredLines,
    "",
  ];
  return lines.join("\n");
}

function escapeTable(value) {
  return String(value ?? "")
    .replaceAll("|", "\\|")
    .replaceAll("\n", "<br>");
}

function assertEqual(actual, expected, label) {
  if (actual !== expected) {
    throw new Error(
      `${label} must be ${JSON.stringify(expected)}, got ${JSON.stringify(actual)}`,
    );
  }
}
