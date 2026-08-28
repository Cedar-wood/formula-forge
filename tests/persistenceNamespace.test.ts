import * as assert from "node:assert/strict";
import test from "node:test";
import {
  FORMULA_FORGE_CREDENTIAL_ORIGIN,
  FORMULA_FORGE_CREDENTIAL_REALM,
  FORMULA_FORGE_CREDENTIAL_REF_PREFIX,
  FORMULA_FORGE_DATA_DIRECTORY,
  FORMULA_FORGE_PREFERENCE_BRANCH,
} from "../src/utils/persistenceNamespace";
import { clearPref, getPref, setPref } from "../src/utils/prefs";

test("Formula Forge owns distinct persistent namespaces", () => {
  assert.deepEqual(
    {
      credentialOrigin: FORMULA_FORGE_CREDENTIAL_ORIGIN,
      credentialRealm: FORMULA_FORGE_CREDENTIAL_REALM,
      credentialRefPrefix: FORMULA_FORGE_CREDENTIAL_REF_PREFIX,
      dataDirectory: FORMULA_FORGE_DATA_DIRECTORY,
      preferenceBranch: FORMULA_FORGE_PREFERENCE_BRANCH,
    },
    {
      credentialOrigin: "https://formula-forge.invalid",
      credentialRealm: "formula-forge-formula-providers",
      credentialRefPrefix: "formula-forge:provider:",
      dataDirectory: "formula-forge",
      preferenceBranch: "extensions.zotero.formulaforge",
    },
  );
});

test("preference access never reads, overwrites, or clears zotero-figure prefs", () => {
  const previousZotero = globalThis.Zotero;
  const originalKey = "extensions.zotero.zoterofigure.syncAnnotations";
  const formulaForgeKey = "extensions.zotero.formulaforge.syncAnnotations";
  const values = new Map<string, unknown>([[originalKey, true]]);
  const accessedKeys: string[] = [];
  globalThis.Zotero = {
    Prefs: {
      clear: (key: string) => {
        accessedKeys.push(key);
        values.delete(key);
      },
      get: (key: string) => {
        accessedKeys.push(key);
        return values.get(key);
      },
      set: (key: string, value: unknown) => {
        accessedKeys.push(key);
        values.set(key, value);
      },
    },
  } as unknown as typeof Zotero;

  try {
    assert.equal(getPref("syncAnnotations"), undefined);
    setPref("syncAnnotations", false);
    assert.equal(getPref("syncAnnotations"), false);
    clearPref("syncAnnotations");
    assert.equal(values.get(originalKey), true);
    assert.equal(values.has(formulaForgeKey), false);
    assert.equal(accessedKeys.includes(originalKey), false);
    assert.equal(
      accessedKeys.every((key) =>
        key.startsWith("extensions.zotero.formulaforge."),
      ),
      true,
    );
  } finally {
    globalThis.Zotero = previousZotero;
  }
});
