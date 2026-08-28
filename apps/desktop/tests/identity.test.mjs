import assert from "node:assert/strict";
import { readFile } from "node:fs/promises";
import test from "node:test";
import { fileURLToPath } from "node:url";
import path from "node:path";

const appRoot = path.resolve(
  path.dirname(fileURLToPath(import.meta.url)),
  "..",
);

async function read(relativePath) {
  return readFile(path.join(appRoot, relativePath), "utf8");
}

test("desktop metadata uses the independent Formula Forge identity", async () => {
  const [packageText, tauriText, cargo, main, credentials, index] =
    await Promise.all([
      read("package.json"),
      read("src-tauri/tauri.conf.json"),
      read("src-tauri/Cargo.toml"),
      read("src-tauri/src/main.rs"),
      read("src-tauri/src/credentials.rs"),
      read("index.html"),
    ]);
  const packageJson = JSON.parse(packageText);
  const tauri = JSON.parse(tauriText);

  assert.equal(packageJson.name, "@formula-forge/desktop");
  assert.equal(tauri.productName, "Formula Forge");
  assert.equal(tauri.identifier, "org.formulaforge.desktop");
  assert.equal(tauri.app.windows[0].title, "Formula Forge");
  assert.match(cargo, /^name = "formula-forge-desktop"$/m);
  assert.match(cargo, /^name = "formula_forge_desktop_lib"$/m);
  assert.match(main, /formula_forge_desktop_lib::run\(\)/);
  assert.match(credentials, /"org\.formulaforge\.desktop\/provider-api"/);
  assert.match(index, /<title>Formula Forge<\/title>/);

  const identitySurface = [tauriText, cargo, main, credentials, index].join(
    "\n",
  );
  assert.doesNotMatch(identitySurface, /org\.zoterofigure\.review/);
  assert.doesNotMatch(identitySurface, /Zotero Figure Review/);
});
