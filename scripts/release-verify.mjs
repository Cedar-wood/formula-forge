import {
  copyFileSync,
  mkdirSync,
  mkdtempSync,
  rmSync,
  statSync,
} from "node:fs";
import { tmpdir } from "node:os";
import path from "node:path";
import { pathToFileURL } from "node:url";
import {
  assertCanonicalNode,
  createSourceArchiveFromGit,
  filesAreByteIdentical,
  formatReleaseError,
  getGitMetadata,
  git,
  loadReleaseContext,
  parseArguments,
  resolveRepositoryPath,
  run,
  runPackageScript,
  sha256File,
  writeJsonAtomic,
} from "./release-common.mjs";
import {
  getRequiredZoteroCanaryRoots,
  getStandardReleaseCanaryRoots,
  requireCredentialCanary,
  scanCredentialCanary,
} from "./credential-canary-scan.mjs";
import { validateXpi } from "./xpi-validation.mjs";

export const COMPATIBILITY_VERIFICATION_FILE =
  "build/release-verification-node22.json";
export const CANONICAL_VERIFICATION_FILE = "build/release-verification.json";

export const COMPATIBILITY_COMMANDS = Object.freeze([
  "npm ci --no-audit --no-fund",
  "npm run check",
  "npm run build",
  "npm run xpi:check",
]);
export const CANONICAL_COMMANDS = Object.freeze([
  "each checkout: npm ci --no-audit --no-fund",
  "checkout-a: npm run check",
  "each checkout: npm run build",
  "each checkout: npm run xpi:check",
]);

export async function verifyRelease({
  allowDirty = false,
  canary,
  compatibility = false,
  runChecks = true,
  scanCanary = true,
  verifyReproducibility = true,
} = {}) {
  const context = loadReleaseContext();
  if (compatibility) {
    if (allowDirty || !runChecks || !scanCanary) {
      throw new Error(
        "The formal compatibility gate cannot allow dirty sources or skip checks/canary scanning",
      );
    }
    assertCompatibilityNode(context);
  } else if (allowDirty) {
    assertDevelopmentNode();
  } else {
    assertCanonicalNode();
  }
  const gitMetadata = getGitMetadata({ allowDirty });
  if (compatibility) {
    return verifyCompatibilityCheckout({ canary, context, gitMetadata });
  }
  return allowDirty
    ? verifyWorkingTree({
        canary,
        context,
        gitMetadata,
        runChecks,
        scanCanary,
        verifyReproducibility,
      })
    : verifyCleanCheckouts({
        canary,
        context,
        gitMetadata,
        runChecks,
        scanCanary,
      });
}

function verifyCompatibilityCheckout({ canary, context, gitMetadata }) {
  const npmExecPath = process.env.npm_execpath;
  if (!npmExecPath) {
    throw new Error(
      "Formal compatibility verification must run through npm so its clean checkout can execute npm ci",
    );
  }
  const temporary = mkdtempSync(
    path.join(tmpdir(), "formula-forge-compatibility-verify-"),
  );
  const worktree = path.join(temporary, "checkout");
  let worktreeAdded = false;
  try {
    git(["worktree", "add", "--detach", worktree, gitMetadata.commit]);
    worktreeAdded = true;
    const environment = {
      SOURCE_DATE_EPOCH: String(gitMetadata.epochSeconds),
    };
    runNpm(
      npmExecPath,
      ["ci", "--no-audit", "--no-fund"],
      worktree,
      environment,
    );
    runNpm(npmExecPath, ["run", "check"], worktree, environment);
    runNpm(npmExecPath, ["run", "build"], worktree, environment);
    runNpm(npmExecPath, ["run", "xpi:check"], worktree, environment);
    const xpi = path.resolve(worktree, context.config.buildXpi);
    const validation = validateXpi({
      context,
      expectedGitMetadata: gitMetadata,
      file: xpi,
      requireCleanBuild: true,
    });
    const credentialCanaryScan = performCanaryScan({
      canary,
      context,
      roots: [xpi],
      scanCanary: true,
      requireZoteroRoots: true,
    });
    const result = {
      schemaVersion: 1,
      version: context.version,
      expectedTag: context.names.tag,
      sourceCommit: gitMetadata.commit,
      sourceTree: gitMetadata.tree,
      sourceDateEpoch: gitMetadata.epochSeconds,
      dirty: false,
      nodeVersion: process.versions.node,
      compatibilityNodeVersion: context.config.compatibilityNodeVersion,
      verificationMode: "clean-compatibility-checkout",
      cleanCheckouts: 1,
      dependencyInstalls: 1,
      commands: [...COMPATIBILITY_COMMANDS],
      xpiFile: context.config.buildXpi,
      xpiSize: statSync(xpi).size,
      xpiSha256: validation.xpiSha256,
      actualXpiValidation: "passed",
      credentialCanaryScan,
    };
    writeJsonAtomic(COMPATIBILITY_VERIFICATION_FILE, result);
    console.log(
      `Compatibility verification passed for ${context.version} on Node ${result.nodeVersion} (${result.xpiSha256})`,
    );
    return result;
  } finally {
    if (worktreeAdded) {
      try {
        git(["worktree", "remove", "--force", worktree]);
      } catch (error) {
        console.error(
          formatReleaseError(
            new Error(
              `Failed to remove compatibility worktree: ${error instanceof Error ? error.message : String(error)}`,
            ),
          ),
        );
      }
    }
    rmSync(temporary, { force: true, recursive: true });
  }
}

function verifyCleanCheckouts({
  canary,
  context,
  gitMetadata,
  runChecks,
  scanCanary,
}) {
  const npmExecPath = process.env.npm_execpath;
  if (!npmExecPath) {
    throw new Error(
      "Formal release verification must run through npm so two clean checkouts can execute npm ci",
    );
  }
  const temporary = mkdtempSync(
    path.join(tmpdir(), "formula-forge-clean-release-verify-"),
  );
  const worktrees = [
    path.join(temporary, "checkout-a"),
    path.join(temporary, "checkout-b"),
  ];
  const addedWorktrees = [];
  try {
    for (const worktree of worktrees) {
      git(["worktree", "add", "--detach", worktree, gitMetadata.commit]);
      addedWorktrees.push(worktree);
    }
    const builds = worktrees.map((worktree, index) => {
      const environment = {
        SOURCE_DATE_EPOCH: String(gitMetadata.epochSeconds),
      };
      runNpm(
        npmExecPath,
        ["ci", "--no-audit", "--no-fund"],
        worktree,
        environment,
      );
      if (runChecks && index === 0) {
        runNpm(npmExecPath, ["run", "check"], worktree, environment);
      }
      runNpm(npmExecPath, ["run", "build"], worktree, environment);
      runNpm(npmExecPath, ["run", "xpi:check"], worktree, environment);
      const xpi = path.resolve(worktree, context.config.buildXpi);
      const source = path.join(temporary, `source-${index + 1}.zip`);
      createSourceArchiveFromGit({
        context,
        cwd: worktree,
        outputFile: source,
        ref: "HEAD",
      });
      const validation = validateXpi({
        context,
        expectedGitMetadata: gitMetadata,
        file: xpi,
        requireCleanBuild: true,
      });
      return { source, validation, worktree, xpi };
    });
    assertMatchingBuilds(builds);

    const publishedXpi = resolveRepositoryPath(context.config.buildXpi);
    mkdirSync(path.dirname(publishedXpi), { recursive: true });
    copyFileSync(builds[0].xpi, publishedXpi);
    const credentialCanaryScan = performCanaryScan({
      canary,
      context,
      roots: [
        builds[0].xpi,
        builds[1].xpi,
        builds[0].source,
        builds[1].source,
        publishedXpi,
      ],
      scanCanary,
      requireZoteroRoots: true,
    });
    return writeVerificationResult({
      context,
      credentialCanaryScan,
      deterministicBuilds: 2,
      gitMetadata,
      sourceArchiveSha256: sha256File(builds[0].source),
      verificationMode: "clean-double-checkout",
      xpi: publishedXpi,
    });
  } finally {
    for (const worktree of addedWorktrees.reverse()) {
      try {
        git(["worktree", "remove", "--force", worktree]);
      } catch (error) {
        console.error(
          formatReleaseError(
            new Error(
              `Failed to remove temporary worktree: ${error instanceof Error ? error.message : String(error)}`,
            ),
          ),
        );
      }
    }
    rmSync(temporary, { force: true, recursive: true });
  }
}

function verifyWorkingTree({
  canary,
  context,
  gitMetadata,
  runChecks,
  scanCanary,
  verifyReproducibility,
}) {
  if (runChecks) runPackageScript("check");
  const temporary = mkdtempSync(
    path.join(tmpdir(), "formula-forge-working-release-verify-"),
  );
  try {
    runPackageScript("build");
    const xpi = resolveRepositoryPath(context.config.buildXpi);
    const first = validateXpi({
      context,
      expectedGitMetadata: gitMetadata,
      file: xpi,
      requireCleanBuild: false,
    });
    const firstCopy = path.join(temporary, context.details.config.xpiFileName);
    copyFileSync(xpi, firstCopy);
    if (verifyReproducibility) {
      runPackageScript("build");
      const second = validateXpi({
        context,
        expectedGitMetadata: gitMetadata,
        file: xpi,
        requireCleanBuild: false,
      });
      if (
        first.xpiSha256 !== second.xpiSha256 ||
        sha256File(firstCopy) !== second.xpiSha256
      ) {
        throw new Error(
          `Production builds are not reproducible: ${first.xpiSha256} != ${second.xpiSha256}`,
        );
      }
    }
    const source = path.join(temporary, context.names.source);
    createSourceArchiveFromGit({
      context,
      outputFile: source,
      ref: gitMetadata.commit,
    });
    const credentialCanaryScan = performCanaryScan({
      canary,
      context,
      roots: [temporary, resolveRepositoryPath("build")],
      scanCanary,
    });
    return writeVerificationResult({
      context,
      credentialCanaryScan,
      deterministicBuilds: verifyReproducibility ? 2 : 1,
      gitMetadata,
      sourceArchiveSha256: sha256File(source),
      verificationMode: "dirty-working-tree-development",
      xpi,
    });
  } finally {
    rmSync(temporary, { force: true, recursive: true });
  }
}

function assertMatchingBuilds(builds) {
  const [first, second] = builds;
  if (
    first.validation.xpiSha256 !== second.validation.xpiSha256 ||
    sha256File(first.xpi) !== sha256File(second.xpi) ||
    !filesAreByteIdentical(first.xpi, second.xpi)
  ) {
    throw new Error(
      `Clean-checkout XPI builds are not reproducible: ${first.validation.xpiSha256} != ${second.validation.xpiSha256}`,
    );
  }
  if (
    sha256File(first.source) !== sha256File(second.source) ||
    !filesAreByteIdentical(first.source, second.source)
  ) {
    throw new Error(
      "Clean-checkout source ZIP archives are not byte-identical",
    );
  }
}

function performCanaryScan({
  canary,
  context,
  requireZoteroRoots = false,
  roots,
  scanCanary,
}) {
  if (!scanCanary) return { status: "skipped", hits: null };
  const zoteroRoots = requireZoteroRoots ? getRequiredZoteroCanaryRoots() : [];
  return {
    ...withoutFindings(
      scanCredentialCanary({
        canary: canary ?? requireCredentialCanary(),
        roots: [
          ...roots,
          ...getStandardReleaseCanaryRoots(context.config.releaseRecordRoot),
          ...zoteroRoots,
        ],
      }),
    ),
    requiredZoteroRootsScanned: zoteroRoots.length,
  };
}

function writeVerificationResult({
  context,
  credentialCanaryScan,
  deterministicBuilds,
  gitMetadata,
  sourceArchiveSha256,
  verificationMode,
  xpi,
}) {
  const result = {
    schemaVersion: 1,
    version: context.version,
    expectedTag: context.names.tag,
    sourceCommit: gitMetadata.commit,
    sourceTree: gitMetadata.tree,
    sourceDateEpoch: gitMetadata.epochSeconds,
    dirty: gitMetadata.dirty,
    nodeVersion: process.versions.node,
    canonicalNodeVersion: context.config.canonicalNodeVersion,
    verificationMode,
    cleanCheckouts: verificationMode === "clean-double-checkout" ? 2 : 0,
    dependencyInstalls: verificationMode === "clean-double-checkout" ? 2 : 0,
    xpiFile: context.config.buildXpi,
    xpiSize: statSync(xpi).size,
    xpiSha256: sha256File(xpi),
    sourceArchiveSha256,
    deterministicBuilds,
    actualXpiValidation: "passed",
    commands:
      verificationMode === "clean-double-checkout"
        ? [...CANONICAL_COMMANDS]
        : ["npm run check", "npm run build"],
    credentialCanaryScan,
  };
  writeJsonAtomic(CANONICAL_VERIFICATION_FILE, result);
  console.log(
    `Release verification passed for ${context.version} (${result.xpiSha256}, ${verificationMode})`,
  );
  return result;
}

function runNpm(npmExecPath, arguments_, cwd, env) {
  run(process.execPath, [npmExecPath, ...arguments_], {
    cwd,
    env,
    stdio: "inherit",
  });
}

function assertDevelopmentNode() {
  const major = Number(process.versions.node.split(".", 1)[0]);
  if (!Number.isSafeInteger(major) || major < 22) {
    throw new Error(
      `Development verification requires Node >=22; running ${process.version}`,
    );
  }
}

function assertCompatibilityNode(context) {
  if (process.versions.node !== context.config.compatibilityNodeVersion) {
    throw new Error(
      `Compatibility verification requires exact Node ${context.config.compatibilityNodeVersion}; running ${process.version}`,
    );
  }
}

function withoutFindings(result) {
  return Object.fromEntries(
    Object.entries(result).filter(([key]) => key !== "findings"),
  );
}

const isDirectRun =
  process.argv[1] && import.meta.url === pathToFileURL(process.argv[1]).href;
if (isDirectRun) {
  const { flags } = parseArguments(process.argv.slice(2));
  verifyRelease({
    allowDirty: flags.has("--allow-dirty"),
    compatibility: flags.has("--compatibility"),
    runChecks: !flags.has("--skip-checks"),
    scanCanary: !flags.has("--skip-canary-scan"),
    verifyReproducibility: !flags.has("--skip-reproducibility"),
  }).catch((error) => {
    console.error(formatReleaseError(error));
    process.exitCode = 1;
  });
}
