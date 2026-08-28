import { statSync } from "node:fs";
import { constants, deflateRawSync } from "node:zlib";
import { readZipEntries, toDosDateTime } from "./deterministic-zip.mjs";
import { sha256Bytes, sha256File } from "./release-common.mjs";

export function validateXpi({
  context,
  expectedGitMetadata,
  file,
  requireCleanBuild = false,
}) {
  const entries = readZipEntries(file);
  const byName = new Map(entries.map((entry) => [entry.name, entry]));
  for (const required of context.config.requiredXpiFiles) {
    if (!byName.has(required)) throw new Error(`XPI is missing ${required}`);
  }
  const names = entries.map(({ name }) => name);
  const expectedOrder = [...names].sort(compareNames);
  if (JSON.stringify(names) !== JSON.stringify(expectedOrder)) {
    throw new Error("XPI entries are not in deterministic lexical order");
  }
  if (entries.some(({ method }) => method !== 0 && method !== 8)) {
    throw new Error("Release XPI contains a non-deterministic ZIP method");
  }
  if (
    new Set(entries.map(({ dosDate, dosTime }) => `${dosDate}:${dosTime}`))
      .size !== 1
  ) {
    throw new Error(
      "Release XPI entries do not share one deterministic timestamp",
    );
  }
  validateDeterministicZipPolicy(entries, expectedGitMetadata);
  const updateManifests = names.filter((name) =>
    /(?:^|\/)update(?:-beta)?\.json$/i.test(name),
  );
  if (updateManifests.length > 0) {
    throw new Error(
      `XPI contains forbidden update manifests: ${updateManifests.join(", ")}`,
    );
  }

  const manifest = readEntryJson(byName, "manifest.json");
  const application = manifest.applications?.zotero;
  assertEqual(manifest.name, context.config.addonName, "manifest name");
  assertEqual(manifest.version, context.version, "manifest version");
  assertEqual(application?.id, context.config.addonID, "manifest add-on ID");
  assertEqual(
    application?.strict_min_version,
    context.config.zoteroMinVersion,
    "manifest minimum Zotero version",
  );
  assertEqual(
    application?.strict_max_version,
    context.config.zoteroMaxVersion,
    "manifest maximum Zotero version",
  );
  assertEqual(
    application?.update_url,
    context.config.updateURL,
    "manifest update URL",
  );
  if (JSON.stringify(manifest).includes("update_link")) {
    throw new Error("XPI manifest contains a forbidden update_link");
  }

  const build = readEntryJson(byName, "formula-forge-build.json");
  assertEqual(build.schemaVersion, 1, "build metadata schema");
  assertEqual(
    build.packageName,
    context.config.packageName,
    "build package name",
  );
  assertEqual(build.version, context.version, "build version");
  assertEqual(build.addonID, context.config.addonID, "build add-on ID");
  assertEqual(
    build.distribution?.updatePolicy,
    context.config.updatePolicy,
    "build update policy",
  );
  assertEqual(
    build.distribution?.updateURL,
    context.config.updateURL,
    "build update URL",
  );
  if (!/^[a-f0-9]{40}$/.test(build.sourceCommit)) {
    throw new Error("Build metadata has an invalid source commit");
  }
  if (!/^[a-f0-9]{40}$/.test(build.sourceTree)) {
    throw new Error("Build metadata has an invalid source tree");
  }
  if (
    !Number.isSafeInteger(build.sourceDateEpoch) ||
    build.sourceDateEpoch < 0
  ) {
    throw new Error("Build metadata has an invalid SOURCE_DATE_EPOCH");
  }
  if (requireCleanBuild && build.dirty !== false) {
    throw new Error("Release XPI was built from a dirty source tree");
  }
  if (
    ![
      context.config.compatibilityNodeVersion,
      context.config.canonicalNodeVersion,
    ].includes(build.nodeVersion)
  ) {
    throw new Error(
      `Build metadata has unsupported Node version ${build.nodeVersion}`,
    );
  }
  assertEqual(
    build.canonicalNodeVersion,
    context.config.canonicalNodeVersion,
    "build canonical Node version",
  );
  assertEqual(
    build.compatibilityNodeVersion,
    context.config.compatibilityNodeVersion,
    "build compatibility Node version",
  );
  if (expectedGitMetadata) {
    assertEqual(
      build.sourceCommit,
      expectedGitMetadata.commit,
      "build source commit",
    );
    assertEqual(
      build.sourceTree,
      expectedGitMetadata.tree,
      "build source tree",
    );
    assertEqual(
      build.sourceDateEpoch,
      expectedGitMetadata.epochSeconds,
      "build source date epoch",
    );
    assertEqual(build.dirty, expectedGitMetadata.dirty, "build dirty state");
  }

  const packagedModelManifest = readEntryJson(byName, "model-manifest.json");
  if (
    JSON.stringify(packagedModelManifest) !==
    JSON.stringify(context.modelManifest)
  ) {
    throw new Error("Packaged model-manifest.json differs from source");
  }
  const expectedModelPath = `chrome/content/${context.model.embeddedPath}`;
  const modelEntries = entries.filter(({ name }) => name.endsWith(".onnx"));
  if (modelEntries.length !== 1 || modelEntries[0].name !== expectedModelPath) {
    throw new Error(
      `XPI must contain exactly one model at ${expectedModelPath}: ${modelEntries
        .map(({ name }) => name)
        .join(", ")}`,
    );
  }
  const modelEntry = modelEntries[0];
  assertEqual(
    modelEntry.data.length,
    context.model.size,
    "packaged model size",
  );
  assertEqual(
    sha256Bytes(modelEntry.data),
    context.model.sha256,
    "packaged model hash",
  );
  assertEqual(build.model?.id, context.model.id, "build model ID");
  assertEqual(build.model?.sha256, context.model.sha256, "build model hash");
  assertEqual(
    build.model?.sourceRevision,
    context.modelManifest.sourceRevision,
    "build model source revision",
  );

  const license = readEntryText(byName, "LICENSE");
  if (!license.includes("GNU AFFERO GENERAL PUBLIC LICENSE")) {
    throw new Error("Packaged project LICENSE is not AGPL-3.0");
  }
  if (!readEntryText(byName, "UPSTREAM.md").includes("4aaf837506848b7b")) {
    throw new Error("Packaged upstream record is incomplete");
  }
  if (!readEntryText(byName, "THIRD_PARTY_NOTICES.md").includes("MuPDF.js")) {
    throw new Error("Packaged third-party notices are incomplete");
  }
  if (!readEntryText(byName, "SOURCE_CODE.md").includes("release:verify")) {
    throw new Error("Packaged source-code instructions are incomplete");
  }
  if (!readEntryText(byName, "MODEL_CARD.md").includes(context.model.sha256)) {
    throw new Error("Packaged model card does not identify the runtime model");
  }
  for (const file of [
    "chrome/content/third-party/onnxruntime-LICENSE",
    "chrome/content/third-party/zotero-plugin-toolkit-LICENSE",
  ]) {
    if (!readEntryText(byName, file).includes("Permission is hereby granted")) {
      throw new Error(`Packaged third-party license is incomplete: ${file}`);
    }
  }

  return {
    build,
    entries: entries.length,
    modelPath: modelEntry.name,
    size: statSync(file).size,
    xpiSha256: sha256File(file),
  };
}

export function validateDeterministicZipPolicy(entries, expectedGitMetadata) {
  const metadata = entries.archiveMetadata;
  if (
    !metadata ||
    metadata.diskNumber !== 0 ||
    metadata.centralDirectoryDisk !== 0 ||
    metadata.entriesOnDisk !== entries.length ||
    metadata.entryCount !== entries.length ||
    metadata.archiveCommentLength !== 0 ||
    metadata.endOffset + 22 !== metadata.archiveSize
  ) {
    throw new Error(
      "Release XPI does not use the canonical single-disk ZIP layout",
    );
  }
  const expectedTimestamp = expectedGitMetadata
    ? toDosDateTime(expectedGitMetadata.epochSeconds)
    : undefined;
  for (const entry of entries) {
    if (
      entry.versionMadeBy !== ((3 << 8) | 20) ||
      entry.versionNeeded !== 20 ||
      entry.flags !== 0x0800 ||
      entry.extraLength !== 0 ||
      entry.commentLength !== 0 ||
      entry.diskStart !== 0 ||
      entry.internalAttributes !== 0 ||
      entry.externalAttributes !== (0o100644 << 16) >>> 0 ||
      entry.localVersionNeeded !== 20 ||
      entry.localFlags !== entry.flags ||
      entry.localMethod !== entry.method ||
      entry.localDosTime !== entry.dosTime ||
      entry.localDosDate !== entry.dosDate ||
      entry.localCrc !== entry.crc ||
      entry.localCompressedSize !== entry.compressedSize ||
      entry.localUncompressedSize !== entry.uncompressedSize ||
      entry.localExtraLength !== 0 ||
      entry.localName !== entry.name
    ) {
      throw new Error(`Release XPI entry ${entry.name} violates ZIP policy`);
    }
    if (
      expectedTimestamp &&
      (entry.dosDate !== expectedTimestamp.dosDate ||
        entry.dosTime !== expectedTimestamp.dosTime)
    ) {
      throw new Error(
        `Release XPI entry ${entry.name} timestamp differs from SOURCE_DATE_EPOCH`,
      );
    }
    const deflated = deflateRawSync(entry.data, {
      level: 9,
      memLevel: 9,
      strategy: constants.Z_DEFAULT_STRATEGY,
    });
    const expectedMethod = deflated.length < entry.data.length ? 8 : 0;
    const expectedPayload = expectedMethod === 8 ? deflated : entry.data;
    if (
      entry.method !== expectedMethod ||
      !entry.compressedData.equals(expectedPayload)
    ) {
      throw new Error(
        `Release XPI entry ${entry.name} differs from canonical compression`,
      );
    }
  }
}

function readEntryJson(entries, name) {
  try {
    return JSON.parse(readEntryText(entries, name));
  } catch (error) {
    throw new Error(`XPI ${name} is not valid JSON: ${error.message}`);
  }
}

function readEntryText(entries, name) {
  const entry = entries.get(name);
  if (!entry) throw new Error(`XPI is missing ${name}`);
  return entry.data.toString("utf8");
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
