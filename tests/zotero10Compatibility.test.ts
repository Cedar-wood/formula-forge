import * as assert from "node:assert/strict";
import { existsSync, readFileSync } from "node:fs";
import test from "node:test";
import packageDetails = require("../package.json");

const ZOTERO_MIN_VERSION = "10.0";
const ZOTERO_MAX_VERSION = "10.0.*";

test("targets Zotero 10 in the install manifest", () => {
  const addonManifest = readJson("addon/manifest.json");
  assertCompatibility(addonManifest.applications?.zotero, "addon manifest");
});

test("uses an identity independent from the upstream Zotero Figure add-on", () => {
  assert.equal(packageDetails.name, "formula-forge");
  assert.equal(packageDetails.private, true);
  assert.equal(packageDetails.engines.node, ">=22");
  assert.match(packageDetails.version, /^0\.1\.0-beta\.\d+$/);
  assert.equal(readJson("package-lock.json").version, packageDetails.version);
  assert.deepEqual(
    {
      addonID: packageDetails.config.addonID,
      addonInstance: packageDetails.config.addonInstance,
      addonName: packageDetails.config.addonName,
      addonRef: packageDetails.config.addonRef,
      prefsPrefix: packageDetails.config.prefsPrefix,
      updateURL: packageDetails.config.updateURL,
      xpiFileName: packageDetails.config.xpiFileName,
    },
    {
      addonID: "formulaforge@formula-forge.invalid",
      addonInstance: "FormulaForge",
      addonName: "Formula Forge",
      addonRef: "formulaforge",
      prefsPrefix: "extensions.zotero.formulaforge",
      updateURL: "https://formula-forge.invalid/update.json",
      xpiFileName: "formula-forge.xpi",
    },
  );
  const metadata = JSON.stringify(packageDetails);
  assert.doesNotMatch(metadata, /zoterofigure@polygon\.org/);
  assert.doesNotMatch(metadata, /MuiseDestiny\/zotero-figure/);
});

test("provides Zotero's required update URL without publishing an update channel", () => {
  const addonManifest = readJson("addon/manifest.json");
  assert.equal(addonManifest.applications.zotero.update_url, "__updateURL__");
  assert.equal(
    packageDetails.config.updateURL,
    "https://formula-forge.invalid/update.json",
  );
  assert.equal(Object.hasOwn(packageDetails.config, "updateLink"), false);
  for (const staleManifest of [
    "scripts/update-template.json",
    "update.json",
    "update-beta.json",
  ]) {
    assert.equal(existsSync(staleManifest), false, staleManifest);
  }
});

function assertCompatibility(value: unknown, label: string): void {
  const application = value as
    | { strict_max_version?: unknown; strict_min_version?: unknown }
    | undefined;
  assert.equal(
    application?.strict_min_version,
    ZOTERO_MIN_VERSION,
    `${label} -> strict_min_version`,
  );
  assert.equal(
    application?.strict_max_version,
    ZOTERO_MAX_VERSION,
    `${label} -> strict_max_version`,
  );
}

function readJson(file: string): any {
  return JSON.parse(readFileSync(file, "utf8"));
}
