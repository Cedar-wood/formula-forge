import { FormulaProviderError } from "./providers/errors";
import {
  ANTHROPIC_ADAPTER_ID,
  OPENAI_COMPATIBLE_ADAPTER_ID,
} from "./providers";
import { validateProfile } from "./providers/shared";
import type { ProviderProfile } from "./providers/types";
import { clearPref, getPref, setPref } from "../../utils/prefs";

const PROFILE_DOCUMENT_VERSION = 1;
const MAX_PROFILES = 32;

interface ProviderProfileDocument {
  schemaVersion: typeof PROFILE_DOCUMENT_VERSION;
  profiles: ProviderProfile[];
}

export interface ProviderProfilePreferenceIO {
  getProfiles(): string | undefined;
  setProfiles(value: string): void;
  getActiveProfileID(): string | undefined;
  setActiveProfileID(value: string | undefined): void;
  getValidatedProfileID(): string | undefined;
  setValidatedProfileID(value: string | undefined): void;
}

export class ProviderProfileRepository {
  constructor(private readonly preferences = createPreferenceIO()) {}

  public list(): ProviderProfile[] {
    const source = this.preferences.getProfiles();
    if (!source?.trim()) return [];
    let decoded: unknown;
    try {
      decoded = JSON.parse(source) as unknown;
    } catch {
      throw new FormulaProviderError("invalid-profile");
    }
    if (
      !isObject(decoded) ||
      decoded.schemaVersion !== PROFILE_DOCUMENT_VERSION ||
      !Array.isArray(decoded.profiles) ||
      decoded.profiles.length > MAX_PROFILES
    ) {
      throw new FormulaProviderError("invalid-profile");
    }
    return decoded.profiles.map((profile) => sanitizeProfile(profile));
  }

  public get(profileID: string): ProviderProfile | undefined {
    return this.list().find(({ id }) => id === profileID);
  }

  public getActive(): ProviderProfile | undefined {
    const activeID = this.preferences.getActiveProfileID()?.trim();
    return activeID ? this.get(activeID) : undefined;
  }

  public getValidatedProfileID(): string | undefined {
    const profileID = this.preferences.getValidatedProfileID()?.trim();
    return profileID && this.get(profileID) ? profileID : undefined;
  }

  public upsert(profileValue: ProviderProfile): ProviderProfile {
    const profile = sanitizeProfile(profileValue);
    const profiles = this.list();
    const index = profiles.findIndex(({ id }) => id === profile.id);
    if (index < 0 && profiles.length >= MAX_PROFILES) {
      throw new FormulaProviderError("invalid-profile");
    }
    const previous = index < 0 ? undefined : profiles[index];
    if (index < 0) profiles.push(profile);
    else profiles[index] = profile;
    this.write(profiles);
    if (
      previous &&
      JSON.stringify(previous) !== JSON.stringify(profile) &&
      this.preferences.getValidatedProfileID() === profile.id
    ) {
      this.preferences.setValidatedProfileID(undefined);
    }
    return { ...profile, roles: [...profile.roles] };
  }

  public remove(profileID: string): void {
    const profiles = this.list().filter(({ id }) => id !== profileID);
    this.write(profiles);
    if (this.preferences.getActiveProfileID() === profileID) {
      this.preferences.setActiveProfileID(undefined);
    }
    if (this.preferences.getValidatedProfileID() === profileID) {
      this.preferences.setValidatedProfileID(undefined);
    }
  }

  public setActive(profileID: string | undefined): void {
    if (profileID && !this.get(profileID)) {
      throw new FormulaProviderError("invalid-profile");
    }
    this.preferences.setActiveProfileID(profileID);
  }

  public setValidated(profileID: string | undefined): void {
    if (profileID && !this.get(profileID)) {
      throw new FormulaProviderError("invalid-profile");
    }
    this.preferences.setValidatedProfileID(profileID);
  }

  private write(profiles: readonly ProviderProfile[]): void {
    const document: ProviderProfileDocument = {
      profiles: profiles.map((profile) => sanitizeProfile(profile)),
      schemaVersion: PROFILE_DOCUMENT_VERSION,
    };
    this.preferences.setProfiles(JSON.stringify(document));
  }
}

function sanitizeProfile(value: unknown): ProviderProfile {
  if (!isObject(value)) throw new FormulaProviderError("invalid-profile");
  const profile: ProviderProfile = {
    adapterId: stringValue(value.adapterId),
    concurrency: numberValue(value.concurrency),
    credentialRef: stringValue(value.credentialRef),
    displayName: stringValue(value.displayName),
    endpoint: stringValue(value.endpoint),
    id: stringValue(value.id),
    model: stringValue(value.model),
    promptVersion: stringValue(value.promptVersion),
    roles: Array.isArray(value.roles) ? [...value.roles] : [],
    schemaVersion: numberValue(value.schemaVersion) as 1,
    timeoutMs: numberValue(value.timeoutMs),
  } as ProviderProfile;
  if (
    profile.adapterId !== OPENAI_COMPATIBLE_ADAPTER_ID &&
    profile.adapterId !== ANTHROPIC_ADAPTER_ID
  ) {
    throw new FormulaProviderError("invalid-profile");
  }
  validateProfile(profile, profile.adapterId);
  return profile;
}

function createPreferenceIO(): ProviderProfilePreferenceIO {
  return {
    getActiveProfileID: () => getPref("activeFormulaProviderProfileID"),
    getProfiles: () => getPref("formulaProviderProfiles"),
    getValidatedProfileID: () => getPref("validatedFormulaProviderProfileID"),
    setActiveProfileID: (value) =>
      value
        ? setPref("activeFormulaProviderProfileID", value)
        : clearPref("activeFormulaProviderProfileID"),
    setProfiles: (value) => setPref("formulaProviderProfiles", value),
    setValidatedProfileID: (value) =>
      value
        ? setPref("validatedFormulaProviderProfileID", value)
        : clearPref("validatedFormulaProviderProfileID"),
  };
}

function isObject(value: unknown): value is Record<string, unknown> {
  return typeof value === "object" && value !== null && !Array.isArray(value);
}

function stringValue(value: unknown): string {
  return typeof value === "string" ? value : "";
}

function numberValue(value: unknown): number {
  return typeof value === "number" ? value : Number.NaN;
}
