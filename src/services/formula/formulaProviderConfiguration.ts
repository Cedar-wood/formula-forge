import type {
  CredentialPersistence,
  CredentialStore,
} from "../../domain/credentials";
import { FORMULA_FORGE_CREDENTIAL_REF_PREFIX } from "../../utils/persistenceNamespace";
import { ZoteroSecureCredentialStore } from "../../platform/zotero/formulaCredentialStore";
import {
  FORMULA_REQUEST_TIMEOUT_MS,
  SILICONFLOW_CHAT_COMPLETIONS_URL,
  SILICONFLOW_FORMULA_MODEL,
} from "./formulaLatexService";
import {
  FallbackCredentialStore,
  MemoryCredentialStore,
} from "./credentialStore";
import { ProviderProfileRepository } from "./providerProfileRepository";
import {
  createBuiltInFormulaProviderRegistry,
  FORMULA_PROMPT_VERSION,
  OPENAI_COMPATIBLE_ADAPTER_ID,
  type FormulaProviderRegistry,
  type ProviderProfile,
} from "./providers";

export const LEGACY_SILICONFLOW_PROFILE_ID = "legacy-siliconflow";
export const LEGACY_SILICONFLOW_CREDENTIAL_REF = `${FORMULA_FORGE_CREDENTIAL_REF_PREFIX}legacy-siliconflow`;

const sharedSessionCredentialStore = new MemoryCredentialStore();

export interface FormulaProviderConfiguration {
  credentials: CredentialStore;
  profiles: ProviderProfileRepository;
  providers: FormulaProviderRegistry;
}

export interface FormulaProviderConfigurationOptions {
  credentials?: CredentialStore;
  profiles?: ProviderProfileRepository;
  providers?: FormulaProviderRegistry;
}

export function createFormulaProviderConfiguration(
  options: FormulaProviderConfigurationOptions = {},
): FormulaProviderConfiguration {
  return {
    credentials:
      options.credentials ??
      new FallbackCredentialStore(
        new ZoteroSecureCredentialStore(),
        sharedSessionCredentialStore,
      ),
    profiles: options.profiles ?? new ProviderProfileRepository(),
    providers: options.providers ?? createBuiltInFormulaProviderRegistry(),
  };
}

export interface LegacyFormulaPreferenceIO {
  getKey(): string | undefined;
  getValidated(): boolean;
  clearKey(): void;
  clearValidated(): void;
}

export interface LegacyFormulaMigrationResult {
  migrated: boolean;
  persistence?: CredentialPersistence;
  profile?: ProviderProfile;
}

export interface LegacyFormulaImportOptions {
  /**
   * Remove values from the supplied source after a verified secure write.
   * Defaults to false so importing from the upstream add-on cannot disable it.
   */
  removeSource?: boolean;
}

/**
 * Imports legacy values supplied by an explicit user-authorized workflow.
 * This function deliberately has no default preference reader: Formula Forge
 * must never probe the original add-on's preference branch on startup.
 */
export async function importLegacySiliconFlowConfiguration(
  configuration: FormulaProviderConfiguration,
  legacy: LegacyFormulaPreferenceIO,
  options: LegacyFormulaImportOptions = {},
): Promise<LegacyFormulaMigrationResult> {
  const key = legacy.getKey()?.trim();
  if (!key) return { migrated: false };
  const profile =
    configuration.profiles.get(LEGACY_SILICONFLOW_PROFILE_ID) ??
    configuration.profiles.upsert(createLegacySiliconFlowProfile());
  if (!configuration.profiles.getActive()) {
    configuration.profiles.setActive(profile.id);
  }
  const persistence = await configuration.credentials.set(
    profile.credentialRef,
    key,
  );
  const verifiedWrite =
    persistence === "secure" &&
    (await configuration.credentials.get(profile.credentialRef)) === key;
  if (verifiedWrite) {
    if (legacy.getValidated()) configuration.profiles.setValidated(profile.id);
    if (options.removeSource) {
      legacy.clearKey();
      legacy.clearValidated();
    }
  }
  return { migrated: verifiedWrite, persistence, profile };
}

export function createLegacySiliconFlowProfile(): ProviderProfile {
  return {
    adapterId: OPENAI_COMPATIBLE_ADAPTER_ID,
    concurrency: 1,
    credentialRef: LEGACY_SILICONFLOW_CREDENTIAL_REF,
    displayName: "SiliconFlow",
    endpoint: SILICONFLOW_CHAT_COMPLETIONS_URL,
    id: LEGACY_SILICONFLOW_PROFILE_ID,
    model: SILICONFLOW_FORMULA_MODEL,
    promptVersion: FORMULA_PROMPT_VERSION,
    roles: ["recognition", "review"],
    schemaVersion: 1,
    timeoutMs: FORMULA_REQUEST_TIMEOUT_MS,
  };
}
