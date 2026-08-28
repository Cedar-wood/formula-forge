import { existsSync } from "node:fs";
import { pathToFileURL } from "node:url";
import {
  assertSupportedNode,
  formatReleaseError,
  getGitMetadata,
  loadReleaseContext,
  parseArguments,
  resolveRepositoryPath,
} from "./release-common.mjs";
import { validateXpi } from "./xpi-validation.mjs";

export function checkXpi({ allowDirty = false, file } = {}) {
  assertSupportedNode();
  const context = loadReleaseContext();
  const git = getGitMetadata({ allowDirty });
  const target = resolveRepositoryPath(file ?? context.config.buildXpi);
  if (!existsSync(target)) throw new Error(`XPI does not exist: ${target}`);
  const result = validateXpi({
    context,
    expectedGitMetadata: git,
    file: target,
    requireCleanBuild: !allowDirty,
  });
  console.log(
    `XPI check passed (${result.entries} entries, ${result.size} bytes, ${result.xpiSha256})`,
  );
  return result;
}

const isDirectRun =
  process.argv[1] && import.meta.url === pathToFileURL(process.argv[1]).href;
if (isDirectRun) {
  const { flags, values } = parseArguments(process.argv.slice(2));
  try {
    checkXpi({
      allowDirty: flags.has("--allow-dirty"),
      file: values.get("--file"),
    });
  } catch (error) {
    console.error(formatReleaseError(error));
    process.exitCode = 1;
  }
}
