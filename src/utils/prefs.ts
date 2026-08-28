import { FORMULA_FORGE_PREFERENCE_BRANCH } from "./persistenceNamespace";

export interface PreferenceSchema {
  autoRecognizeFormula: boolean;
  duplicateMode: "replace-page" | "skip-existing";
  activeFormulaProviderProfileID: string;
  formulaProviderProfiles: string;
  galleryComparisonLayouts: string;
  galleryImageScale: number;
  galleryViewMode: "document-columns" | "document-tree" | "waterfall";
  siliconFlowApiKey: string;
  siliconFlowApiKeyValidated: boolean;
  syncAnnotations: boolean;
  validatedFormulaProviderProfileID: string;
  view: "All" | "Annotation" | "Figure";
}

export function getPref<Key extends keyof PreferenceSchema>(
  key: Key,
): PreferenceSchema[Key] | undefined {
  return Zotero.Prefs.get(`${FORMULA_FORGE_PREFERENCE_BRANCH}.${key}`, true) as
    | PreferenceSchema[Key]
    | undefined;
}

export function setPref<Key extends keyof PreferenceSchema>(
  key: Key,
  value: PreferenceSchema[Key],
): void {
  Zotero.Prefs.set(`${FORMULA_FORGE_PREFERENCE_BRANCH}.${key}`, value, true);
}

export function clearPref(key: keyof PreferenceSchema): void {
  return Zotero.Prefs.clear(`${FORMULA_FORGE_PREFERENCE_BRANCH}.${key}`, true);
}
