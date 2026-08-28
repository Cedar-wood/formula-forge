import * as assert from "node:assert/strict";
import { execFileSync } from "node:child_process";
import { mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import * as path from "node:path";
import test from "node:test";
import { pathToFileURL } from "node:url";

interface ReleaseCommonModule {
  createSourceArchiveFromGit(options: {
    context: {
      config: { artifactStem: string };
      version: string;
    };
    cwd?: string;
    outputFile: string;
    ref: string;
  }): { entries: number; epochSeconds: number; size: number };
  getGitMetadata(options?: { allowDirty?: boolean; cwd?: string }): {
    commit: string;
  };
}

interface DeterministicZipModule {
  readZipEntries(file: string): Array<{
    data: Buffer;
    name: string;
  }>;
}

test("source archives use committed Git contents and deterministic ZIP metadata", async () => {
  const { createSourceArchiveFromGit, getGitMetadata } =
    (await importReleaseScript(
      "scripts/release-common.mjs",
    )) as ReleaseCommonModule;
  const { readZipEntries } = (await importReleaseScript(
    "scripts/deterministic-zip.mjs",
  )) as DeterministicZipModule;
  const root = mkdtempSync(
    path.join(tmpdir(), "formula-forge-source-archive-test-"),
  );
  try {
    git(root, ["init"]);
    git(root, ["config", "user.name", "Release Test"]);
    git(root, ["config", "user.email", "release-test@local.invalid"]);
    writeFileSync(
      path.join(root, ".gitattributes"),
      "excluded.txt export-ignore\n",
    );
    writeFileSync(path.join(root, "included.txt"), "committed\n");
    writeFileSync(path.join(root, "excluded.txt"), "excluded\n");
    git(root, ["add", "."]);
    git(root, ["commit", "-m", "fixture"], {
      GIT_AUTHOR_DATE: "2024-01-02T03:04:06Z",
      GIT_COMMITTER_DATE: "2024-01-02T03:04:06Z",
    });
    const commit = git(root, ["rev-parse", "HEAD"]);

    writeFileSync(path.join(root, "included.txt"), "dirty workspace\n");
    writeFileSync(path.join(root, "untracked.txt"), "untracked\n");
    const context = {
      config: { artifactStem: "formula-forge" },
      version: "9.9.9-test",
    };
    const first = path.join(root, "first.zip");
    const second = path.join(root, "second.zip");
    const firstResult = createSourceArchiveFromGit({
      context,
      cwd: root,
      outputFile: first,
      ref: commit,
    });
    const secondResult = createSourceArchiveFromGit({
      context,
      cwd: root,
      outputFile: second,
      ref: commit,
    });
    assert.equal(firstResult.epochSeconds, 1_704_164_646);
    assert.equal(secondResult.epochSeconds, firstResult.epochSeconds);
    assert.equal(readFileSync(first).equals(readFileSync(second)), true);

    const entries = readZipEntries(first);
    assert.deepEqual(
      entries.map(({ name }) => name),
      [
        "formula-forge-9.9.9-test/.gitattributes",
        "formula-forge-9.9.9-test/included.txt",
      ],
    );
    assert.equal(entries[1].data.toString("utf8").trim(), "committed");
    assert.equal(getGitMetadata({ cwd: root }).commit, commit);

    git(root, ["remote", "add", "origin", "https://example.invalid/repo.git"]);
    assert.throws(
      () => getGitMetadata({ cwd: root }),
      /must not configure Git remotes: origin/,
    );
  } finally {
    rmSync(root, { force: true, recursive: true });
  }
});

function git(
  cwd: string,
  arguments_: string[],
  environment: NodeJS.ProcessEnv = {},
): string {
  return execFileSync("git", arguments_, {
    cwd,
    encoding: "utf8",
    env: { ...process.env, ...environment },
    stdio: ["ignore", "pipe", "pipe"],
  }).trim();
}

function importReleaseScript(file: string): Promise<unknown> {
  return runtimeImport(pathToFileURL(path.resolve(file)).href);
}

// eslint-disable-next-line no-new-func -- keep this import native when esbuild bundles tests.
const runtimeImport = Function("specifier", "return import(specifier);") as (
  specifier: string,
) => Promise<unknown>;
