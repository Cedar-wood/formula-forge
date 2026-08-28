export type CredentialPersistence = "secure" | "session";

export interface CredentialStoreCapability {
  securePersistence: boolean;
}

export interface CredentialStore {
  probe(): Promise<CredentialStoreCapability>;
  get(credentialRef: string): Promise<string | undefined>;
  getPersistence(
    credentialRef: string,
  ): Promise<CredentialPersistence | undefined>;
  set(
    credentialRef: string,
    credential: string,
  ): Promise<CredentialPersistence>;
  remove(credentialRef: string): Promise<void>;
}

export class CredentialStoreUnavailableError extends Error {
  constructor() {
    super("Secure credential storage is unavailable");
    this.name = "CredentialStoreUnavailableError";
  }
}

export function normalizeCredentialRef(value: string): string {
  const normalized = value.trim();
  if (!/^[A-Za-z0-9:._-]{1,200}$/.test(normalized)) {
    throw new Error("Credential reference is invalid");
  }
  return normalized;
}

export function normalizeCredential(value: string): string {
  const normalized = value.trim();
  if (
    !normalized ||
    normalized.length > 16_384 ||
    /[\r\n\0]/.test(normalized)
  ) {
    throw new Error("Credential is invalid");
  }
  return normalized;
}
