/**
 * Persistent identifiers owned exclusively by Formula Forge.
 *
 * These values must never alias the original zotero-figure add-on. Keeping
 * them in one module makes accidental cross-read/cross-write regressions easy
 * to test when branding or packaging changes.
 */
export const FORMULA_FORGE_DATA_DIRECTORY = "formula-forge";
export const FORMULA_FORGE_PREFERENCE_BRANCH = "extensions.zotero.formulaforge";
export const FORMULA_FORGE_CREDENTIAL_ORIGIN = "https://formula-forge.invalid";
export const FORMULA_FORGE_CREDENTIAL_REALM = "formula-forge-formula-providers";
export const FORMULA_FORGE_CREDENTIAL_REF_PREFIX = "formula-forge:provider:";
