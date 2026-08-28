export const WINDOWS_REPORT_CHECK_IDS = Object.freeze([
  "installation-and-lifecycle",
  "reader-20-open-close-cycles",
  "analysis-cancel-reanalysis-10-cycles",
  "gallery-review-overlap",
  "migration-and-filesystem-faults",
  "large-library-and-display-scaling",
  "credential-restart-and-canary",
]);

export function validateWindowsReport(
  report,
  { canaryID, context, git, xpiSha256 },
) {
  assertEqual(report.schemaVersion, 1, "report schema");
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
  if (!Array.isArray(report.environments) || report.environments.length !== 4) {
    throw new Error(
      "Windows report requires exactly four OS/Zotero environments",
    );
  }
  const requiredEnvironments = new Set([
    "Windows 10|minimum-10.0.0",
    "Windows 10|latest-10.0.x",
    "Windows 11|minimum-10.0.0",
    "Windows 11|latest-10.0.x",
  ]);
  for (const environment of report.environments) {
    if (
      !["Windows 10", "Windows 11"].includes(environment.osVersion) ||
      typeof environment.osBuild !== "string" ||
      environment.osBuild.trim().length < 1 ||
      environment.architecture !== "x64" ||
      !["minimum-10.0.0", "latest-10.0.x"].includes(environment.zoteroTrack) ||
      typeof environment.zoteroVersion !== "string" ||
      !/^10\.0\.\d+$/u.test(environment.zoteroVersion) ||
      (environment.zoteroTrack === "minimum-10.0.0" &&
        environment.zoteroVersion !== context.spec.minimumZoteroVersion) ||
      (environment.zoteroTrack === "latest-10.0.x" &&
        environment.zoteroVersion !== context.spec.latestZoteroVersion) ||
      typeof environment.hardware !== "string" ||
      environment.hardware.trim().length < 1 ||
      environment.sourceCommit !== git.commit ||
      environment.sourceTree !== git.tree ||
      environment.xpiSha256 !== xpiSha256 ||
      environment.status !== "pass" ||
      typeof environment.evidence !== "string" ||
      environment.evidence.trim().length < 1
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
  if (
    !Array.isArray(report.checks) ||
    report.checks.length !== WINDOWS_REPORT_CHECK_IDS.length
  ) {
    throw new Error(
      "Windows report does not contain the exact required checks",
    );
  }
  const missingChecks = new Set(WINDOWS_REPORT_CHECK_IDS);
  for (const check of report.checks) {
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
  return report;
}

export function renderWindowsReportMarkdown(report) {
  const lines = [
    `# Formula Forge ${report.version} Windows test report`,
    "",
    `- Expected tag: \`${report.expectedTag}\``,
    `- Candidate: \`${report.candidateID}\``,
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
