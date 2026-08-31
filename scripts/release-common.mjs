import { spawnSync } from "node:child_process";
import { createHash, randomUUID } from "node:crypto";
import {
  cpSync,
  existsSync,
  linkSync,
  mkdirSync,
  mkdtempSync,
  readFileSync,
  readdirSync,
  renameSync,
  rmSync,
  statSync,
  writeFileSync,
} from "node:fs";
import { tmpdir } from "node:os";
import path from "node:path";
import { fileURLToPath } from "node:url";
import { createDeterministicZip } from "./deterministic-zip.mjs";

export const REPOSITORY_ROOT = path.resolve(
  path.dirname(fileURLToPath(import.meta.url)),
  "..",
);

export const WINDOWS_FULL_MATRIX_PROFILE = "windows-full-matrix-v1";

export function loadReleaseContext() {
  const details = readJson("package.json");
  const lock = readJson("package-lock.json");
  const config = readJson("release/release-config.json");
  const specFile = path.join(
    config.versionSpecDirectory,
    `${details.version}.json`,
  );
  const spec = readJson(specFile);
  const modelManifest = readJson("model-manifest.json");
  const model = modelManifest.variants?.find(
    ({ id }) => id === modelManifest.recommendedVariant,
  );
  if (!model)
    throw new Error("Recommended model is absent from model-manifest.json");

  assertEqual(details.name, config.packageName, "package name");
  assertEqual(
    JSON.stringify(config.gitIdentity),
    JSON.stringify({
      name: "Formula Forge Maintainer",
      email: "formula-forge@local.invalid",
    }),
    "release Git identity",
  );
  assertEqual(details.private, true, "package private flag");
  assertEqual(lock.name, details.name, "lockfile name");
  assertEqual(lock.version, details.version, "lockfile version");
  assertEqual(lock.packages?.[""]?.name, details.name, "lockfile root name");
  assertEqual(
    lock.packages?.[""]?.version,
    details.version,
    "lockfile root version",
  );
  assertEqual(details.config?.addonID, config.addonID, "add-on ID");
  assertEqual(details.config?.addonName, config.addonName, "add-on name");
  assertEqual(details.config?.updateURL, config.updateURL, "update URL");
  assertEqual(
    Object.hasOwn(details.config ?? {}, "updateLink"),
    false,
    "updateLink absence",
  );
  assertEqual(config.updatePolicy, "manual-only", "update policy");
  if (
    !Array.isArray(config.immutableBaseRefs) ||
    config.immutableBaseRefs.length !== 2
  ) {
    throw new Error("Release config must bind exactly two immutable base refs");
  }
  assertEqual(
    JSON.stringify(config.securityRules?.requiredZoteroCanaryRoots),
    JSON.stringify([
      "FORMULA_FORGE_ZOTERO_PROFILE_ROOT",
      "FORMULA_FORGE_ZOTERO_DATA_ROOT",
    ]),
    "required Zotero canary roots",
  );
  assertEqual(
    config.securityRules?.canaryIdentity,
    "sha256-domain-separated-v1",
    "canary identity policy",
  );
  assertEqual(spec.version, details.version, "version-spec version");
  assertEqual(spec.versionSource, "package.json", "version source");
  if (!Array.isArray(spec.allowedAbandonedTags)) {
    throw new Error("Version spec allowedAbandonedTags must be an array");
  }
  if (!Array.isArray(spec.historicalReleaseTags)) {
    throw new Error("Version spec historicalReleaseTags must be an array");
  }
  validateVersionTagBindings(spec.historicalReleaseTags, "historical");
  validateVersionTagBindings(spec.allowedAbandonedTags, "abandoned");
  const recordedVersionTags = [
    ...spec.historicalReleaseTags,
    ...spec.allowedAbandonedTags,
  ];
  if (
    new Set(recordedVersionTags.map(({ tag }) => tag)).size !==
      recordedVersionTags.length ||
    recordedVersionTags.some(
      ({ tag }) => !isEarlierReleaseTag(tag, details.version),
    )
  ) {
    throw new Error(
      "Version spec recorded tags must be unique releases older than the current version",
    );
  }
  assertEqual(
    spec.requiredWindowsMatrixRuns,
    1,
    "required Windows matrix runs",
  );
  assertEqual(
    spec.rcPromotionRegressionRoundsRequired,
    2,
    "RC promotion regression rounds",
  );
  assertEqual(spec.minimumZoteroVersion, "10.0", "minimum Zotero version");
  if (
    !/^10\.0\.[1-9]\d*$/u.test(spec.latestZoteroVersion ?? "") ||
    spec.latestZoteroVersion === spec.minimumZoteroVersion
  ) {
    throw new Error(
      "Version spec must pin a latest Zotero 10 patch newer than 10.0",
    );
  }
  if (!/^\d{4}-\d{2}-\d{2}$/u.test(spec.latestZoteroVersionVerifiedAt ?? "")) {
    throw new Error("Version spec must date its latest Zotero verification");
  }
  assertEqual(
    spec.latestZoteroVersionSource,
    "https://www.zotero.org/support/changelog",
    "latest Zotero version source",
  );
  if (!/^0\.1\.0-beta\.\d+$/.test(details.version)) {
    throw new Error(`Unsupported release version ${details.version}`);
  }
  if (!/^>=22(?:\.0(?:\.0)?)?$/.test(details.engines?.node ?? "")) {
    throw new Error("package.json engines.node must require Node 22 or newer");
  }
  for (const [label, nodeVersion] of [
    ["canonical Node version", config.canonicalNodeVersion],
    ["compatibility Node version", config.compatibilityNodeVersion],
  ]) {
    if (!/^\d+\.\d+\.\d+$/.test(nodeVersion ?? "")) {
      throw new Error(`${label} must be an exact semantic version`);
    }
  }
  if (config.canonicalNodeVersion === config.compatibilityNodeVersion) {
    throw new Error(
      "Canonical and compatibility Node versions must be distinct",
    );
  }

  const version = details.version;
  const names = {
    bundle: `${config.artifactStem}-${version}-${config.bundleSuffix}`,
    reportJson: `${config.artifactStem}-${version}-windows-test-report.json`,
    reportMarkdown: `${config.artifactStem}-${version}-windows-test-report.md`,
    source: `${config.artifactStem}-${version}-source.zip`,
    tag: `${config.tagPrefix}${version}`,
    xpi: `${config.artifactStem}-${version}.xpi`,
  };
  assertEqual(
    config.artifactNames?.xpi?.replace("{version}", version),
    names.xpi,
    "configured XPI filename",
  );
  assertEqual(
    config.artifactNames?.source?.replace("{version}", version),
    names.source,
    "configured source filename",
  );
  assertEqual(spec.expectedTag, names.tag, "version-spec expected tag");
  const windowsReportProfile = resolveWindowsReportProfile({ config, spec });
  const windowsReportTemplate = resolveWindowsReportTemplate({
    config,
    spec,
  });
  assertEqual(
    config.artifactNames?.completion,
    config.recordCompleteFile,
    "completion filename",
  );
  assertEqual(
    JSON.stringify(config.deterministicZip),
    JSON.stringify({
      entryOrder: "lexical-posix-path",
      timestampSource: "SOURCE_DATE_EPOCH",
      fileMode: "0644",
      compression: "deflate-raw-or-store-if-smaller",
      compressionLevel: 9,
      memoryLevel: 9,
      zip64: false,
      symlinks: "reject",
    }),
    "deterministic ZIP policy",
  );
  return {
    config,
    details,
    lock,
    model,
    modelManifest,
    names,
    spec,
    specFile,
    version,
    windowsReportProfile,
    windowsReportTemplate,
  };
}

export function resolveWindowsReportProfile({ config, spec }) {
  const profile = spec.windowsReportProfile ?? WINDOWS_FULL_MATRIX_PROFILE;
  const templates = config.windowsReportTemplates;
  if (
    typeof profile !== "string" ||
    !templates ||
    typeof templates !== "object" ||
    typeof templates[profile] !== "string"
  ) {
    throw new Error(`Unsupported Windows report profile ${String(profile)}`);
  }
  return profile;
}

export function resolveWindowsReportTemplate(context) {
  const profile = resolveWindowsReportProfile(context);
  const template = context.config.windowsReportTemplates[profile];
  if (
    profile === WINDOWS_FULL_MATRIX_PROFILE &&
    template !== context.config.windowsReportTemplate
  ) {
    throw new Error(
      "Full Windows matrix profile must retain the legacy report template",
    );
  }
  return template;
}

export function getGitMetadata({
  allowDirty = true,
  cwd = REPOSITORY_ROOT,
} = {}) {
  const repositoryRoot = resolveRepositoryPath(cwd);
  const gitHere = (arguments_) =>
    git(arguments_, {
      cwd: repositoryRoot,
      env: { GIT_CONFIG_VALUE_0: repositoryRoot },
    });
  const remotes = gitHere(["remote"]).split(/\r?\n/).filter(Boolean);
  if (remotes.length > 0) {
    throw new Error(
      `Release repository must not configure Git remotes: ${remotes.join(", ")}`,
    );
  }
  const commit = gitHere(["rev-parse", "HEAD"]);
  const tree = gitHere(["rev-parse", "HEAD^{tree}"]);
  const epochSeconds = Number(gitHere(["show", "-s", "--format=%ct", "HEAD"]));
  const status = gitHere(["status", "--porcelain=v1", "--untracked-files=all"]);
  const dirty = status.length > 0;
  if (dirty && !allowDirty) {
    throw new Error(`Release operations require a clean Git tree:\n${status}`);
  }
  return { commit, dirty, epochSeconds, status, tree };
}

export function createSourceArchiveFromGit({
  context,
  cwd = REPOSITORY_ROOT,
  outputFile,
  ref = "HEAD",
}) {
  if (!context?.config?.artifactStem || !context?.version) {
    throw new Error("Source archive release context is required");
  }
  if (!outputFile) throw new Error("Source archive outputFile is required");
  if (typeof ref !== "string" || ref.length === 0) {
    throw new Error("Source archive Git ref is required");
  }

  const repositoryRoot = resolveRepositoryPath(cwd);
  const destination = resolveRepositoryPath(outputFile);
  const gitOptions = {
    cwd: repositoryRoot,
    env: { GIT_CONFIG_VALUE_0: repositoryRoot },
  };
  const commitRef = `${ref}^{commit}`;
  const epochText = git(["show", "-s", "--format=%ct", commitRef], gitOptions);
  if (!/^\d+$/.test(epochText)) {
    throw new Error(`Git ref ${ref} has an invalid commit epoch`);
  }
  const epochSeconds = Number(epochText);
  if (!Number.isSafeInteger(epochSeconds) || epochSeconds < 0) {
    throw new Error(`Git ref ${ref} has an unsupported commit epoch`);
  }

  const temporary = mkdtempSync(
    path.join(tmpdir(), "formula-forge-source-archive-"),
  );
  const archiveTar = path.join(temporary, "source.tar");
  const sourceDirectory = path.join(temporary, "source");
  mkdirSync(sourceDirectory);
  try {
    git(["archive", "--format=tar", `--output=${archiveTar}`, ref], gitOptions);
    run("tar", ["-xf", archiveTar, "-C", sourceDirectory], {
      cwd: temporary,
    });
    return {
      ...createDeterministicZip({
        sourceDirectory,
        outputFile: destination,
        epochSeconds,
        prefix: `${context.config.artifactStem}-${context.version}/`,
      }),
      epochSeconds,
      ref,
    };
  } finally {
    rmSync(temporary, { force: true, recursive: true });
  }
}

export function getSourceDateEpoch(gitMetadata) {
  const override = process.env.SOURCE_DATE_EPOCH;
  if (override !== undefined) {
    const parsed = Number(override);
    if (!Number.isSafeInteger(parsed) || parsed < 0) {
      throw new Error("SOURCE_DATE_EPOCH must be a non-negative integer");
    }
    return parsed;
  }
  return gitMetadata.epochSeconds;
}

export function assertSupportedNode() {
  const { config } = loadReleaseContext();
  const allowed = [
    config.compatibilityNodeVersion,
    config.canonicalNodeVersion,
  ];
  if (!allowed.includes(process.versions.node)) {
    throw new Error(
      `Release verification requires exact Node ${allowed.join(" or ")}; running ${process.version}`,
    );
  }
}

export function assertCanonicalNode() {
  const { config } = loadReleaseContext();
  if (process.versions.node !== config.canonicalNodeVersion) {
    throw new Error(
      `Release candidates require exact canonical Node ${config.canonicalNodeVersion}; running ${process.version}`,
    );
  }
}

export function getReleaseRecordPaths(context = loadReleaseContext()) {
  const root = resolveRepositoryPath(context.config.releaseRecordRoot);
  const version = path.join(root, context.version);
  return {
    artifacts: path.join(version, context.config.artifactDirectoryName),
    complete: path.join(version, context.config.recordCompleteFile),
    history: path.join(version, context.config.historyDirectoryName),
    index: path.join(root, context.config.indexFile),
    root,
    version,
  };
}

export function git(arguments_, options = {}) {
  return run("git", arguments_, {
    ...options,
    env: {
      GIT_CONFIG_COUNT: "1",
      GIT_CONFIG_KEY_0: "safe.directory",
      GIT_CONFIG_VALUE_0: REPOSITORY_ROOT,
      ...options.env,
    },
  }).trim();
}

export function assertAllGitObjectsReachable(repositoryRoot) {
  const root = resolveRepositoryPath(repositoryRoot);
  const options = {
    cwd: root,
    env: { GIT_CONFIG_VALUE_0: root },
  };
  const reachable = new Set(
    git(["rev-list", "--objects", "--all"], options)
      .split(/\r?\n/u)
      .filter(Boolean)
      .map((line) => {
        const match = /^([a-f0-9]{40})(?: |$)/u.exec(line);
        if (!match) {
          throw new Error(
            "Git reachable-object inventory contains an invalid record",
          );
        }
        return match[1];
      }),
  );
  const allObjects = git(
    [
      "cat-file",
      "--batch-all-objects",
      "--batch-check=%(objectname) %(objecttype)",
    ],
    options,
  )
    .split(/\r?\n/u)
    .filter(Boolean)
    .map((line) => {
      const match = /^([a-f0-9]{40}) (blob|commit|tag|tree)$/u.exec(line);
      if (!match) {
        throw new Error("Git all-object inventory contains an invalid record");
      }
      return match[1];
    });
  const all = new Set(allObjects);
  if (
    all.size !== allObjects.length ||
    all.size !== reachable.size ||
    [...all].some((object) => !reachable.has(object))
  ) {
    throw new Error(
      "Release Git bundle object database differs from the exact refs-reachable closure",
    );
  }
  return { objects: all.size };
}

export function run(command, arguments_, options = {}) {
  const result = spawnSync(command, arguments_, {
    cwd: options.cwd ?? REPOSITORY_ROOT,
    encoding: options.encoding ?? "utf8",
    env: { ...process.env, ...options.env },
    maxBuffer: options.maxBuffer ?? 64 * 1024 * 1024,
    stdio: options.stdio,
  });
  if (result.error) throw result.error;
  if (result.status !== 0) {
    const output = [result.stdout, result.stderr]
      .filter(Boolean)
      .join("\n")
      .trim();
    throw new Error(
      `${command} ${arguments_.join(" ")} failed with status ${result.status}${
        output ? `:\n${output}` : ""
      }`,
    );
  }
  return typeof result.stdout === "string"
    ? result.stdout
    : (result.stdout ?? "");
}

export function runPackageScript(name, extraArguments = []) {
  const npmExecPath = process.env.npm_execpath;
  if (!npmExecPath) {
    const directScripts = {
      build: ["scripts/build.mjs", "production"],
      "build:check": ["scripts/check-build.mjs"],
      "check:scripts": ["scripts/check-scripts.mjs"],
      test: ["scripts/run-tests.mjs"],
    };
    const direct = directScripts[name];
    if (!direct) {
      throw new Error(
        `Run this operation through npm so it can invoke the ${name} package script`,
      );
    }
    return run(process.execPath, [...direct, ...extraArguments], {
      stdio: "inherit",
    });
  }
  return run(
    process.execPath,
    [npmExecPath, "run", name, "--", ...extraArguments],
    {
      stdio: "inherit",
    },
  );
}

export function readJson(file) {
  return JSON.parse(readFileSync(resolveRepositoryPath(file), "utf8"));
}

export function writeJsonAtomic(file, value) {
  writeTextAtomic(file, `${JSON.stringify(value, null, 2)}\n`);
}

export function writeJsonOnceAtomic(file, value, options) {
  return writeTextOnceAtomic(
    file,
    `${JSON.stringify(value, null, 2)}\n`,
    options,
  );
}

export function writeTextAtomic(file, value) {
  const target = resolveRepositoryPath(file);
  mkdirSync(path.dirname(target), { recursive: true });
  const temporary = `${target}.part-${process.pid}-${randomUUID()}`;
  writeFileSync(temporary, value, "utf8");
  rmSync(target, { force: true });
  renameSync(temporary, target);
}

export function writeTextOnceAtomic(file, value, { temporaryDirectory } = {}) {
  const target = resolveRepositoryPath(file);
  if (existsSync(target)) {
    const existing = readFileSync(target, "utf8");
    if (existing !== value) {
      throw new Error(
        `Refusing to overwrite different immutable record ${target}`,
      );
    }
    return { existing: true };
  }
  mkdirSync(path.dirname(target), { recursive: true });
  const temporaryRoot = temporaryDirectory
    ? resolveRepositoryPath(temporaryDirectory)
    : path.dirname(target);
  mkdirSync(temporaryRoot, { recursive: true });
  const temporary = path.join(
    temporaryRoot,
    `.part-${path.basename(target)}-${process.pid}-${randomUUID()}`,
  );
  writeFileSync(temporary, value, "utf8");
  try {
    // Linking a fully written sibling is an atomic, no-replace publication on
    // the local Windows filesystem. Unlike rename, it cannot replace a marker
    // that appeared after the initial existence check.
    linkSync(temporary, target);
  } catch (error) {
    if (existsSync(target) && readFileSync(target, "utf8") === value) {
      return { existing: true };
    }
    throw error;
  } finally {
    rmSync(temporary, { force: true });
  }
  return { existing: false };
}

export function sha256File(file) {
  return createHash("sha256")
    .update(readFileSync(resolveRepositoryPath(file)))
    .digest("hex");
}

export function sha256Bytes(bytes) {
  return createHash("sha256").update(bytes).digest("hex");
}

export function formatReleaseError(error) {
  const message = error instanceof Error ? error.message : String(error);
  const canary = process.env.FORMULA_FORGE_CREDENTIAL_CANARY;
  if (typeof canary !== "string" || Buffer.byteLength(canary, "utf8") < 16) {
    return `Release command failed: ${message}`;
  }
  const raw = Buffer.from(canary, "utf8");
  const base64 = raw.toString("base64");
  const base64Url = base64.replaceAll("+", "-").replaceAll("/", "_");
  const utf16Le = Buffer.from(canary, "utf16le");
  const utf16Be = Buffer.from(utf16Le);
  for (let index = 0; index + 1 < utf16Be.length; index += 2) {
    const first = utf16Be[index];
    utf16Be[index] = utf16Be[index + 1];
    utf16Be[index + 1] = first;
  }
  let urlEncoded = "";
  try {
    urlEncoded = encodeURIComponent(canary);
  } catch {
    // An ill-formed surrogate cannot be URL encoded, but the other exact
    // representations are still safe to redact.
  }
  const representations = new Set([
    canary,
    JSON.stringify(canary).slice(1, -1),
    urlEncoded,
    base64,
    base64.replace(/=+$/u, ""),
    base64Url,
    base64Url.replace(/=+$/u, ""),
    utf16Le.toString("latin1"),
    utf16Be.toString("latin1"),
  ]);
  let redacted = message;
  for (const representation of [...representations].sort(
    (left, right) => right.length - left.length,
  )) {
    if (representation) {
      redacted = redacted.replaceAll(representation, "[REDACTED-CANARY]");
    }
  }
  return `Release command failed: ${redacted}`;
}

export function filesAreByteIdentical(left, right) {
  const leftFile = resolveRepositoryPath(left);
  const rightFile = resolveRepositoryPath(right);
  if (statSync(leftFile).size !== statSync(rightFile).size) return false;
  return readFileSync(leftFile).equals(readFileSync(rightFile));
}

export function publishFileOnceAtomic(source, target) {
  const sourceFile = resolveRepositoryPath(source);
  const targetFile = resolveRepositoryPath(target);
  if (existsSync(targetFile)) {
    if (!filesAreByteIdentical(sourceFile, targetFile)) {
      throw new Error(
        `Refusing to overwrite different immutable file ${targetFile}`,
      );
    }
    return { existing: true };
  }
  mkdirSync(path.dirname(targetFile), { recursive: true });
  try {
    // A hard link publishes a fully written file atomically and cannot replace
    // a destination that wins the race after the existence check.
    linkSync(sourceFile, targetFile);
  } catch (error) {
    if (
      existsSync(targetFile) &&
      filesAreByteIdentical(sourceFile, targetFile)
    ) {
      return { existing: true };
    }
    throw error;
  }
  return { existing: false };
}

export function formatChecksumFile(files, baseDirectory) {
  return [...files]
    .sort(compareNames)
    .map((file) => `${sha256File(path.join(baseDirectory, file))}  ${file}`)
    .join("\n")
    .concat("\n");
}

export function verifyChecksumFile(directory, checksumFile = "SHA256SUMS.txt") {
  const root = resolveRepositoryPath(directory);
  const lines = readFileSync(path.join(root, checksumFile), "utf8")
    .split(/\r?\n/)
    .filter(Boolean);
  if (lines.length === 0) throw new Error(`${checksumFile} is empty`);
  const declaredFiles = [];
  const uniqueFiles = new Set();
  for (const line of lines) {
    const match = line.match(/^([a-f0-9]{64})  ([^\\]+)$/);
    if (!match) throw new Error(`Invalid checksum line: ${line}`);
    const relativeFile = match[2];
    if (
      relativeFile === checksumFile ||
      uniqueFiles.has(relativeFile) ||
      relativeFile
        .split("/")
        .some((part) => !part || part === "." || part === "..")
    ) {
      throw new Error(`Unsafe or duplicate checksum target ${relativeFile}`);
    }
    uniqueFiles.add(relativeFile);
    declaredFiles.push(relativeFile);
    const target = path.resolve(root, relativeFile);
    if (!isWithin(root, target) || !statSync(target).isFile()) {
      throw new Error(`Unsafe or missing checksum target ${relativeFile}`);
    }
    if (sha256File(target) !== match[1]) {
      throw new Error(`Checksum mismatch for ${relativeFile}`);
    }
  }
  const actualFiles = listFiles(root).filter((file) => file !== checksumFile);
  const expectedFiles = [...declaredFiles].sort(compareNames);
  if (JSON.stringify(actualFiles) !== JSON.stringify(expectedFiles)) {
    throw new Error(
      `${checksumFile} does not describe the exact artifact file set`,
    );
  }
  return lines.length;
}

export function getExpectedReleaseArtifactFiles(
  context = loadReleaseContext(),
) {
  return [
    "CANDIDATE-MANIFEST.json",
    "CHANGELOG.md",
    "LICENSE",
    "MODEL_CARD.md",
    "NODE22-VERIFICATION.json",
    "NODE24-VERIFICATION.json",
    "RELEASE-MANIFEST.json",
    "RELEASE_NOTES.md",
    "SHA256SUMS.txt",
    "SOURCE_CODE.md",
    "THIRD_PARTY_NOTICES.md",
    "UPSTREAM.md",
    context.names.reportJson,
    context.names.reportMarkdown,
    context.names.source,
    context.names.xpi,
  ].sort(compareNames);
}

export function assertExactReleaseArtifactInventory(
  context = loadReleaseContext(),
  directory = getReleaseRecordPaths(context).artifacts,
) {
  if (
    JSON.stringify(listFiles(directory)) !==
    JSON.stringify(getExpectedReleaseArtifactFiles(context))
  ) {
    throw new Error("Release artifacts contain unexpected or missing files");
  }
}

export function listFiles(directory, prefix = "") {
  const root = resolveRepositoryPath(directory);
  return readdirSync(root, { withFileTypes: true })
    .sort((left, right) => compareNames(left.name, right.name))
    .flatMap((entry) => {
      const relative = prefix ? `${prefix}/${entry.name}` : entry.name;
      if (entry.isDirectory()) {
        return listFiles(path.join(root, entry.name), relative);
      }
      if (!entry.isFile()) {
        throw new Error(
          `Release directory contains a non-file entry: ${relative}`,
        );
      }
      return [relative];
    });
}

export function compareDirectories(left, right) {
  const leftFiles = listFiles(left);
  const rightFiles = listFiles(right);
  if (JSON.stringify(leftFiles) !== JSON.stringify(rightFiles)) return false;
  return leftFiles.every(
    (file) =>
      sha256File(path.join(left, file)) === sha256File(path.join(right, file)),
  );
}

export function promoteDirectory(staging, target) {
  const source = resolveRepositoryPath(staging);
  const destination = resolveRepositoryPath(target);
  if (existsSync(destination)) {
    if (compareDirectories(source, destination)) return { existing: true };
    throw new Error(
      `Refusing to overwrite different release directory ${destination}`,
    );
  }
  mkdirSync(path.dirname(destination), { recursive: true });
  renameSync(source, destination);
  return { existing: false };
}

export function copyDirectoryAtomic(source, target) {
  const destination = resolveRepositoryPath(target);
  if (existsSync(destination)) {
    if (compareDirectories(source, destination)) return { existing: true };
    throw new Error(`Refusing to overwrite different backup ${destination}`);
  }
  mkdirSync(path.dirname(destination), { recursive: true });
  const temporary = `${destination}.part-${process.pid}-${randomUUID()}`;
  cpSync(resolveRepositoryPath(source), temporary, { recursive: true });
  renameSync(temporary, destination);
  return { existing: false };
}

export function verifyCompletedReleaseRecordStructure(
  context = loadReleaseContext(),
  paths = getReleaseRecordPaths(context),
  {
    completion: suppliedCompletion,
    verifyGitAnchor = true,
    verifyRestoredRepository,
  } = {},
) {
  const isPublished = suppliedCompletion === undefined;
  if (isPublished && !existsSync(paths.complete)) {
    throw new Error(
      `Release record is incomplete: ${paths.complete} is missing`,
    );
  }
  if (!isPublished && existsSync(paths.complete)) {
    throw new Error(
      "Cannot preflight a completion value after the completion marker exists",
    );
  }
  assertExactReleaseArtifactInventory(context, paths.artifacts);
  const complete = isPublished ? readJson(paths.complete) : suppliedCompletion;
  assertEqual(complete.schemaVersion, 1, "release completion schema");
  assertEqual(complete.version, context.version, "release completion version");
  assertEqual(
    complete.expectedTag,
    context.names.tag,
    "release completion tag",
  );
  assertVersionDirectoryEntries(context, paths, isPublished);
  if (!/^[a-f0-9]{40}$/.test(complete.tagObject ?? "")) {
    throw new Error(
      "Release completion record has an invalid annotated tag object",
    );
  }
  verifyChecksumFile(paths.artifacts);
  const releaseManifest = readJson(
    path.join(paths.artifacts, "RELEASE-MANIFEST.json"),
  );
  const candidateManifestFile = path.join(
    paths.artifacts,
    "CANDIDATE-MANIFEST.json",
  );
  const candidateManifestSha256 = sha256File(candidateManifestFile);
  assertEqual(
    complete.candidateID,
    releaseManifest.candidate?.id,
    "completed candidate ID",
  );
  assertEqual(
    complete.candidateManifestSha256,
    releaseManifest.candidate?.manifestSha256,
    "completed candidate manifest hash",
  );
  assertEqual(
    releaseManifest.candidate?.manifestFile,
    "CANDIDATE-MANIFEST.json",
    "release candidate manifest filename",
  );
  assertEqual(
    complete.candidateManifestSha256,
    candidateManifestSha256,
    "candidate manifest artifact hash",
  );
  const candidateManifest = readJson(candidateManifestFile);
  assertEqual(
    candidateManifest.candidateID,
    complete.candidateID,
    "candidate manifest ID",
  );
  assertEqual(
    candidateManifest.sourceCommit,
    complete.sourceCommit,
    "candidate source commit",
  );
  for (const [kind, file] of [
    ["compatibility", "NODE22-VERIFICATION.json"],
    ["canonical", "NODE24-VERIFICATION.json"],
  ]) {
    const candidateBinding = candidateManifest[`${kind}Verification`];
    const releaseBinding = releaseManifest.build?.[`${kind}Verification`];
    assertEqual(candidateBinding?.file, file, `${kind} receipt filename`);
    assertEqual(releaseBinding?.file, file, `${kind} release receipt filename`);
    const hash = sha256File(path.join(paths.artifacts, file));
    assertEqual(
      candidateBinding?.sha256,
      hash,
      `${kind} candidate receipt hash`,
    );
    assertEqual(releaseBinding?.sha256, hash, `${kind} release receipt hash`);
    const receipt = readJson(path.join(paths.artifacts, file));
    assertEqual(
      receipt.sourceCommit,
      complete.sourceCommit,
      `${kind} receipt source commit`,
    );
    assertEqual(
      receipt.sourceTree,
      complete.sourceTree,
      `${kind} receipt source tree`,
    );
    assertEqual(
      receipt.credentialCanaryScan?.canaryID,
      complete.credentialCanaryScan?.canaryID,
      `${kind} receipt canary ID`,
    );
  }
  assertEqual(
    releaseManifest.source?.commit,
    complete.sourceCommit,
    "release-manifest source commit",
  );
  assertEqual(
    releaseManifest.source?.tree,
    complete.sourceTree,
    "release-manifest source tree",
  );
  assertEqual(
    complete.windowsReportSha256,
    releaseManifest.windowsReport?.sha256,
    "completed Windows report hash",
  );
  assertEqual(
    sha256File(path.join(paths.artifacts, context.names.reportJson)),
    complete.windowsReportSha256,
    "Windows report artifact hash",
  );
  assertEqual(
    complete.credentialCanaryScan?.status,
    "passed",
    "completed canary status",
  );
  assertEqual(complete.credentialCanaryScan?.hits, 0, "completed canary hits");
  assertEqual(
    sha256File(path.join(paths.artifacts, "RELEASE-MANIFEST.json")),
    complete.releaseManifestSha256,
    "release manifest hash",
  );
  assertEqual(
    sha256File(path.join(paths.artifacts, "SHA256SUMS.txt")),
    complete.checksumFileSha256,
    "checksum-file hash",
  );
  if (!/^[a-f0-9]{64}$/u.test(complete.credentialCanaryScan?.canaryID ?? "")) {
    throw new Error("Release completion record has an invalid canary ID");
  }
  assertEqual(
    complete.credentialCanaryScan?.requiredZoteroRootsScanned,
    2,
    "completed Zotero roots scanned",
  );
  assertEqual(
    releaseManifest.credentialCanaryScan?.canaryID,
    complete.credentialCanaryScan.canaryID,
    "release-manifest/completion canary ID",
  );
  assertEqual(
    releaseManifest.credentialCanaryScan?.status,
    "passed",
    "release-manifest canary status",
  );
  assertEqual(
    releaseManifest.credentialCanaryScan?.hits,
    0,
    "release-manifest canary hits",
  );
  assertEqual(
    releaseManifest.credentialCanaryScan?.requiredZoteroRootsScanned,
    2,
    "release-manifest Zotero roots scanned",
  );
  const windowsReport = readJson(
    path.join(paths.artifacts, context.names.reportJson),
  );
  assertEqual(
    windowsReport.credentialCanaryID,
    complete.credentialCanaryScan.canaryID,
    "Windows-report/completion canary ID",
  );
  const requiredHistoryFiles = [
    "001-bundle-prepared.json",
    "002-tag-created.json",
  ];
  if (
    !Array.isArray(complete.history) ||
    JSON.stringify(complete.history.map(({ file }) => file)) !==
      JSON.stringify(requiredHistoryFiles)
  ) {
    throw new Error("Release completion record has incomplete history");
  }
  const prepared = readJson(
    path.join(paths.history, "001-bundle-prepared.json"),
  );
  const tagged = readJson(path.join(paths.history, "002-tag-created.json"));
  verifyReleaseHistorySemantics({
    complete,
    context,
    prepared,
    tagged,
  });
  if (verifyGitAnchor) {
    verifyAnnotatedReleaseTag({ complete, context, tagged });
  }
  for (const entry of complete.history) {
    if (
      typeof entry?.file !== "string" ||
      !/^[a-z0-9._-]+\.json$/i.test(entry.file)
    ) {
      throw new Error("Release completion record has an unsafe history path");
    }
    assertEqual(
      sha256File(path.join(paths.history, entry.file)),
      entry.sha256,
      `history hash for ${entry.file}`,
    );
  }
  const expectedBundleFile = `${context.version}.bundle`;
  assertEqual(
    complete.gitBundle?.file,
    expectedBundleFile,
    "release Git bundle file",
  );
  assertEqual(
    sha256File(path.join(paths.history, expectedBundleFile)),
    complete.gitBundle?.sha256,
    "release Git bundle hash",
  );
  const expectedBundleChecksum = `${expectedBundleFile}.sha256`;
  assertEqual(
    complete.gitBundle?.checksumFile,
    expectedBundleChecksum,
    "release Git bundle checksum file",
  );
  assertEqual(
    sha256File(path.join(paths.history, expectedBundleChecksum)),
    complete.gitBundle?.checksumFileSha256,
    "release Git bundle checksum-file hash",
  );
  assertEqual(
    readFileSync(path.join(paths.history, expectedBundleChecksum), "utf8"),
    `${complete.gitBundle.sha256}  ${expectedBundleFile}\n`,
    "release Git bundle checksum contents",
  );
  if (verifyGitAnchor) {
    verifyCompletedReleaseGitBundle({
      bundle: path.join(paths.history, expectedBundleFile),
      complete,
      context,
      verifyRestoredRepository,
    });
  }
  assertEqual(
    sha256File(path.join(paths.artifacts, context.names.xpi)),
    complete.xpiSha256,
    "completed XPI hash",
  );
  const expectedHistoryFiles = [
    ...complete.history.map(({ file }) => file),
    expectedBundleFile,
    expectedBundleChecksum,
  ].sort(compareNames);
  if (new Set(expectedHistoryFiles).size !== expectedHistoryFiles.length) {
    throw new Error(
      "Release completion record contains duplicate history files",
    );
  }
  if (
    JSON.stringify(listFiles(paths.history)) !==
    JSON.stringify(expectedHistoryFiles)
  ) {
    throw new Error("Release history contains unrecorded or missing files");
  }
  return complete;
}

function verifyReleaseHistorySemantics({
  complete,
  context,
  prepared,
  tagged,
}) {
  for (const [actual, expected, label] of [
    [prepared.schemaVersion, 1, "prepared history schema"],
    [prepared.sequence, 1, "prepared history sequence"],
    [prepared.event, "bundle-prepared", "prepared history event"],
    [prepared.version, complete.version, "prepared history version"],
    [prepared.expectedTag, complete.expectedTag, "prepared history tag"],
    [prepared.sourceCommit, complete.sourceCommit, "prepared history commit"],
    [prepared.sourceTree, complete.sourceTree, "prepared history tree"],
    [prepared.xpiSha256, complete.xpiSha256, "prepared history XPI hash"],
    [prepared.candidateID, complete.candidateID, "prepared candidate ID"],
    [
      prepared.candidateManifestFile,
      "CANDIDATE-MANIFEST.json",
      "prepared candidate manifest filename",
    ],
    [
      prepared.candidateManifestSha256,
      complete.candidateManifestSha256,
      "prepared candidate manifest hash",
    ],
    [
      prepared.releaseManifestSha256,
      complete.releaseManifestSha256,
      "prepared release manifest hash",
    ],
    [
      prepared.checksumFileSha256,
      complete.checksumFileSha256,
      "prepared checksum hash",
    ],
    [prepared.credentialCanaryScan?.status, "passed", "prepared canary status"],
    [prepared.credentialCanaryScan?.hits, 0, "prepared canary hits"],
    [
      prepared.credentialCanaryScan?.canaryID,
      complete.credentialCanaryScan.canaryID,
      "prepared canary ID",
    ],
    [
      prepared.credentialCanaryScan?.requiredZoteroRootsScanned,
      2,
      "prepared Zotero roots scanned",
    ],
    [tagged.schemaVersion, 1, "tag history schema"],
    [tagged.sequence, 2, "tag history sequence"],
    [tagged.event, "tag-created", "tag history event"],
    [tagged.version, complete.version, "tag history version"],
    [tagged.tag, complete.expectedTag, "tag history tag"],
    [tagged.tagObject, complete.tagObject, "tag history object"],
    [tagged.sourceCommit, complete.sourceCommit, "tag history commit"],
    [tagged.candidateID, complete.candidateID, "tag history candidate"],
    [
      tagged.candidateManifestSha256,
      complete.candidateManifestSha256,
      "tag history candidate manifest hash",
    ],
    [
      tagged.releaseManifestSha256,
      complete.releaseManifestSha256,
      "tag history release manifest hash",
    ],
    [
      tagged.checksumFileSha256,
      complete.checksumFileSha256,
      "tag history checksum hash",
    ],
    [tagged.xpiSha256, complete.xpiSha256, "tag history XPI hash"],
    [
      tagged.windowsReportSha256,
      complete.windowsReportSha256,
      "tag history Windows report hash",
    ],
    [tagged.gitBundleFile, complete.gitBundle.file, "tag history bundle file"],
    [
      tagged.gitBundleSha256,
      complete.gitBundle.sha256,
      "tag history bundle hash",
    ],
  ]) {
    assertEqual(actual, expected, label);
  }
  assertEqual(
    JSON.stringify(tagged.gitBundleRefs),
    JSON.stringify(complete.gitBundle.refs),
    "tag history Git bundle refs",
  );
  for (const [value, label] of [
    [prepared.recordedAt, "prepared recordedAt"],
    [tagged.recordedAt, "tag recordedAt"],
    [complete.completedAt, "completion completedAt"],
  ]) {
    if (typeof value !== "string" || !Number.isFinite(Date.parse(value))) {
      throw new Error(`${label} must be a valid timestamp`);
    }
  }
  assertEqual(context.names.tag, complete.expectedTag, "completed context tag");
}

function verifyCompletedReleaseGitBundle({
  bundle,
  complete,
  context,
  verifyRestoredRepository,
}) {
  const recordedRefs = complete.gitBundle?.refs;
  if (
    !Array.isArray(recordedRefs) ||
    recordedRefs.length === 0 ||
    recordedRefs.some((entry) => typeof entry !== "string")
  ) {
    throw new Error("Release completion record has invalid Git bundle refs");
  }
  const sortedRecordedRefs = [...recordedRefs].sort(compareNames);
  if (
    new Set(recordedRefs).size !== recordedRefs.length ||
    JSON.stringify(recordedRefs) !== JSON.stringify(sortedRecordedRefs)
  ) {
    throw new Error("Release Git bundle refs must be unique and sorted");
  }

  git(["bundle", "verify", bundle]);
  const listedRefs = git(["bundle", "list-heads", bundle])
    .split(/\r?\n/u)
    .filter(Boolean)
    .sort(compareNames);
  if (JSON.stringify(listedRefs) !== JSON.stringify(recordedRefs)) {
    throw new Error(
      "Release Git bundle refs differ from the completion record",
    );
  }

  const refs = new Map();
  for (const line of recordedRefs) {
    const match = /^([a-f0-9]{40}) (HEAD|refs\/[A-Za-z0-9._\/-]+)$/u.exec(line);
    if (!match || refs.has(match[2])) {
      throw new Error(
        "Release Git bundle contains an invalid or duplicate ref",
      );
    }
    refs.set(match[2], match[1]);
  }

  const requiredRefs = new Map([
    ["HEAD", complete.sourceCommit],
    ["refs/heads/main", complete.sourceCommit],
    [`refs/heads/stabilize/${context.version}`, complete.sourceCommit],
    [`refs/tags/${complete.expectedTag}`, complete.tagObject],
    ...context.config.immutableBaseRefs.map(({ ref, tagObject }) => [
      ref,
      tagObject,
    ]),
  ]);
  const recordedHistoricalTags = [
    ...context.spec.historicalReleaseTags,
    ...context.spec.allowedAbandonedTags,
  ];
  for (const { tag, tagObject } of recordedHistoricalTags) {
    requiredRefs.set(`refs/tags/${tag}`, tagObject);
  }
  for (const [ref, object] of requiredRefs) {
    assertEqual(refs.get(ref), object, `release Git bundle ref ${ref}`);
  }
  const allowedExactRefs = new Set(requiredRefs.keys());
  for (const ref of refs.keys()) {
    if (allowedExactRefs.has(ref)) continue;
    throw new Error(`Release Git bundle contains an unexpected ref: ${ref}`);
  }

  const temporary = mkdtempSync(
    path.join(tmpdir(), "formula-forge-completed-bundle-"),
  );
  const restored = path.join(temporary, "restored");
  try {
    git(
      [
        "clone",
        "--quiet",
        "--no-checkout",
        "--branch",
        complete.expectedTag,
        bundle,
        restored,
      ],
      { cwd: temporary },
    );
    const restoredOptions = {
      cwd: restored,
      env: { GIT_CONFIG_VALUE_0: restored },
    };
    assertAllGitObjectsReachable(restored);
    assertEqual(
      git(["rev-parse", "HEAD"], restoredOptions),
      complete.sourceCommit,
      "restored release bundle commit",
    );
    assertEqual(
      git(["rev-parse", "HEAD^{tree}"], restoredOptions),
      complete.sourceTree,
      "restored release bundle tree",
    );
    assertEqual(
      git(["rev-parse", complete.expectedTag], restoredOptions),
      complete.tagObject,
      "restored release bundle tag object",
    );
    assertEqual(
      git(["cat-file", "-t", complete.tagObject], restoredOptions),
      "tag",
      "restored release bundle tag type",
    );
    for (const { ref, tagObject, targetCommit } of context.config
      .immutableBaseRefs) {
      assertEqual(
        git(["rev-parse", ref], restoredOptions),
        tagObject,
        `restored immutable tag object ${ref}`,
      );
      assertEqual(
        git(["rev-parse", `${ref}^{commit}`], restoredOptions),
        targetCommit,
        `restored immutable tag target ${ref}`,
      );
    }
    const [upstream, baseline] = context.config.immutableBaseRefs;
    assertEqual(
      git(
        ["merge-base", upstream.targetCommit, baseline.targetCommit],
        restoredOptions,
      ),
      upstream.targetCommit,
      "restored upstream/baseline ancestry",
    );
    assertEqual(
      git(
        ["merge-base", baseline.targetCommit, complete.sourceCommit],
        restoredOptions,
      ),
      baseline.targetCommit,
      "restored baseline/release ancestry",
    );
    for (const [ref, object] of refs) {
      git(["cat-file", "-e", object], restoredOptions);
      if (
        ref.startsWith("refs/tags/v") &&
        ref !== `refs/tags/${complete.expectedTag}`
      ) {
        assertEqual(
          git(["cat-file", "-t", object], restoredOptions),
          "tag",
          `restored historical tag type ${ref}`,
        );
      }
    }
    for (const { tag, tagObject, targetCommit } of recordedHistoricalTags) {
      const ref = `refs/tags/${tag}`;
      assertEqual(
        git(["rev-parse", ref], restoredOptions),
        tagObject,
        `restored recorded tag object ${ref}`,
      );
      assertEqual(
        git(["rev-parse", `${ref}^{commit}`], restoredOptions),
        targetCommit,
        `restored recorded tag target ${ref}`,
      );
    }
    if (verifyRestoredRepository !== undefined) {
      if (typeof verifyRestoredRepository !== "function") {
        throw new Error("Restored-repository verifier must be a function");
      }
      verifyRestoredRepository(restored);
    }
  } finally {
    rmSync(temporary, { force: true, recursive: true });
  }
}

function verifyAnnotatedReleaseTag({ complete, context, tagged }) {
  const tag = complete.expectedTag;
  assertEqual(git(["cat-file", "-t", tag]), "tag", "release tag object type");
  assertEqual(
    git(["rev-parse", tag]),
    complete.tagObject,
    "release tag object",
  );
  assertEqual(
    git(["rev-parse", `${tag}^{commit}`]),
    complete.sourceCommit,
    "release tag target",
  );
  const contents = git(["cat-file", "-p", tag]);
  const separator = contents.indexOf("\n\n");
  if (separator < 0) throw new Error("Release tag object is malformed");
  const headers = contents.slice(0, separator).split("\n");
  const tagger = headers.filter((line) => line.startsWith("tagger "));
  const identity = context.config.gitIdentity;
  const expectedTagger = new RegExp(
    `^tagger ${escapeRegularExpression(identity.name)} <${escapeRegularExpression(identity.email)}> \\d+ [+-]\\d{4}$`,
    "u",
  );
  if (tagger.length !== 1 || !expectedTagger.test(tagger[0])) {
    throw new Error("Release tag has an invalid tagger identity");
  }
  if (/-----BEGIN (?:PGP|SSH) SIGNATURE-----/u.test(contents)) {
    throw new Error("Release tag must be unsigned");
  }
  const expectedMessage = [
    `Formula Forge ${complete.version}`,
    "",
    `Release-Commit: ${complete.sourceCommit}`,
    `Release-Manifest-SHA256: ${complete.releaseManifestSha256}`,
    `SHA256SUMS-SHA256: ${complete.checksumFileSha256}`,
    `XPI-SHA256: ${complete.xpiSha256}`,
    `Windows-Report-SHA256: ${complete.windowsReportSha256}`,
    `Candidate-ID: ${complete.candidateID}`,
    `Candidate-Manifest-SHA256: ${complete.candidateManifestSha256}`,
    "Distribution: manual-only",
  ].join("\n");
  assertEqual(
    contents.slice(separator + 2),
    expectedMessage,
    "release tag message",
  );
  assertEqual(
    tagged.tagObject,
    complete.tagObject,
    "tag history anchor object",
  );
}

function escapeRegularExpression(value) {
  return value.replace(/[.*+?^${}()|[\]\\]/gu, "\\$&");
}

function validateVersionTagBindings(bindings, label) {
  const seen = new Set();
  for (const binding of bindings) {
    if (
      !/^v0\.1\.0-(?:beta|rc)\.\d+$/u.test(binding?.tag ?? "") ||
      !/^[a-f0-9]{40}$/u.test(binding?.tagObject ?? "") ||
      !/^[a-f0-9]{40}$/u.test(binding?.targetCommit ?? "") ||
      seen.has(binding.tag)
    ) {
      throw new Error(`Version spec has an invalid ${label} tag binding`);
    }
    seen.add(binding.tag);
  }
}

function isEarlierReleaseTag(tag, currentVersion) {
  const parse = (value) => {
    const match = /^(?:v)?0\.1\.0-(beta|rc)\.(\d+)$/u.exec(value);
    if (!match) return undefined;
    return {
      sequence: Number(match[2]),
      stage: match[1] === "beta" ? 0 : 1,
    };
  };
  const candidate = parse(tag);
  const current = parse(currentVersion);
  if (!candidate || !current) return false;
  return (
    candidate.stage < current.stage ||
    (candidate.stage === current.stage && candidate.sequence < current.sequence)
  );
}

export function verifyPreparedReleaseRecordLayout(
  context = loadReleaseContext(),
  paths = getReleaseRecordPaths(context),
) {
  assertVersionDirectoryEntries(context, paths, false);
}

function assertExactVersionDirectory(context, paths) {
  assertVersionDirectoryEntries(context, paths, true);
}

function assertVersionDirectoryEntries(context, paths, completed) {
  const expected = new Map([
    [context.config.artifactDirectoryName, "directory"],
    [context.config.historyDirectoryName, "directory"],
    ...(completed ? [[context.config.recordCompleteFile, "file"]] : []),
  ]);
  const entries = readdirSync(paths.version, { withFileTypes: true });
  if (entries.length !== expected.size) {
    throw new Error(
      "Completed release version directory has unexpected entries",
    );
  }
  for (const entry of entries) {
    const kind = entry.isDirectory()
      ? "directory"
      : entry.isFile()
        ? "file"
        : "other";
    if (expected.get(entry.name) !== kind) {
      throw new Error(
        `Completed release version directory has an unexpected ${kind}: ${entry.name}`,
      );
    }
  }
}

export function rebuildReleaseIndex(
  context = loadReleaseContext(),
  rootOverride,
) {
  const root = rootOverride
    ? resolveRepositoryPath(rootOverride)
    : getReleaseRecordPaths(context).root;
  const indexFile = path.join(root, context.config.indexFile);
  mkdirSync(root, { recursive: true });
  const records = [];
  for (const entry of readdirSync(root, { withFileTypes: true }).sort(
    (left, right) => compareNames(left.name, right.name),
  )) {
    if (!entry.isDirectory() || entry.name.startsWith(".")) continue;
    const versionDirectory = path.join(root, entry.name);
    const completeFile = path.join(
      versionDirectory,
      context.config.recordCompleteFile,
    );
    if (!existsSync(completeFile)) continue;
    const complete = readJson(completeFile);
    if (complete.version !== entry.name || complete.schemaVersion !== 1) {
      throw new Error(`Invalid completed release record ${completeFile}`);
    }
    records.push({
      version: complete.version,
      expectedTag: complete.expectedTag,
      sourceCommit: complete.sourceCommit,
      xpiSha256: complete.xpiSha256,
      completedAt: complete.completedAt,
      record: `${complete.version}/${context.config.recordCompleteFile}`,
      recordSha256: sha256File(completeFile),
    });
  }
  const index = {
    schemaVersion: 1,
    packageName: context.config.packageName,
    records,
  };
  writeJsonAtomic(indexFile, index);
  return index;
}

export function createTemporaryDirectory(parent, label) {
  const directory = path.join(
    resolveRepositoryPath(parent),
    `.part-${label}-${process.pid}-${randomUUID()}`,
  );
  mkdirSync(directory, { recursive: true });
  return directory;
}

export function resolveRepositoryPath(file) {
  return path.isAbsolute(file)
    ? path.resolve(file)
    : path.resolve(REPOSITORY_ROOT, file);
}

export function assertWithinRepository(file) {
  const target = resolveRepositoryPath(file);
  if (!isWithin(REPOSITORY_ROOT, target)) {
    throw new Error(`Path is outside the repository: ${target}`);
  }
  return target;
}

export function renderTokens(value, replacements) {
  if (typeof value === "string") {
    return Object.entries(replacements).reduce(
      (result, [key, replacement]) =>
        result.replaceAll(`__${key}__`, String(replacement)),
      value,
    );
  }
  if (Array.isArray(value)) {
    return value.map((item) => renderTokens(item, replacements));
  }
  if (value && typeof value === "object") {
    return Object.fromEntries(
      Object.entries(value).map(([key, item]) => [
        key,
        renderTokens(item, replacements),
      ]),
    );
  }
  return value;
}

export function parseArguments(arguments_) {
  const values = new Map();
  const flags = new Set();
  for (let index = 0; index < arguments_.length; index += 1) {
    const argument = arguments_[index];
    if (!argument.startsWith("--"))
      throw new Error(`Unexpected argument ${argument}`);
    const next = arguments_[index + 1];
    if (next && !next.startsWith("--")) {
      values.set(argument, next);
      index += 1;
    } else {
      flags.add(argument);
    }
  }
  return { flags, values };
}

function assertEqual(actual, expected, label) {
  if (actual !== expected) {
    throw new Error(
      `${label} must be ${JSON.stringify(expected)}, got ${JSON.stringify(actual)}`,
    );
  }
}

function isWithin(parent, child) {
  const relative = path.relative(path.resolve(parent), path.resolve(child));
  return (
    relative === "" ||
    (!relative.startsWith("..") && !path.isAbsolute(relative))
  );
}

function compareNames(left, right) {
  return left < right ? -1 : left > right ? 1 : 0;
}
