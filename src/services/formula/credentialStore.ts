import type {
  CredentialPersistence,
  CredentialStore,
  CredentialStoreCapability,
} from "../../domain/credentials";
import { CredentialStoreUnavailableError } from "../../domain/credentials";
import {
  normalizeCredential,
  normalizeCredentialRef,
} from "../../domain/credentials";

export class MemoryCredentialStore implements CredentialStore {
  private readonly credentials = new Map<string, string>();

  public async probe(): Promise<CredentialStoreCapability> {
    return { securePersistence: false };
  }

  public async get(credentialRef: string): Promise<string | undefined> {
    return this.credentials.get(credentialRef);
  }

  public async getPersistence(
    credentialRef: string,
  ): Promise<CredentialPersistence | undefined> {
    return this.credentials.has(credentialRef) ? "session" : undefined;
  }

  public async set(
    credentialRef: string,
    credential: string,
  ): Promise<CredentialPersistence> {
    this.credentials.set(
      normalizeCredentialRef(credentialRef),
      normalizeCredential(credential),
    );
    return "session";
  }

  public async remove(credentialRef: string): Promise<void> {
    this.credentials.delete(normalizeCredentialRef(credentialRef));
  }
}

/** Uses secure storage when it passes a live probe and falls back to memory. */
export class FallbackCredentialStore implements CredentialStore {
  constructor(
    private readonly secure: CredentialStore,
    private readonly session: MemoryCredentialStore,
  ) {}

  public async probe(): Promise<CredentialStoreCapability> {
    try {
      return await this.secure.probe();
    } catch {
      return { securePersistence: false };
    }
  }

  public async get(credentialRef: string): Promise<string | undefined> {
    const sessionValue = await this.session.get(credentialRef);
    if (sessionValue !== undefined) return sessionValue;
    try {
      if (!(await this.secure.probe()).securePersistence) return undefined;
      return await this.secure.get(credentialRef);
    } catch {
      return undefined;
    }
  }

  public async getPersistence(
    credentialRef: string,
  ): Promise<CredentialPersistence | undefined> {
    if ((await this.session.getPersistence(credentialRef)) === "session") {
      return "session";
    }
    try {
      if (!(await this.secure.probe()).securePersistence) return undefined;
      return await this.secure.getPersistence(credentialRef);
    } catch {
      return undefined;
    }
  }

  public async set(
    credentialRef: string,
    credential: string,
  ): Promise<CredentialPersistence> {
    const normalizedRef = normalizeCredentialRef(credentialRef);
    const normalizedCredential = normalizeCredential(credential);
    try {
      if ((await this.secure.probe()).securePersistence) {
        const persistence = await this.secure.set(
          normalizedRef,
          normalizedCredential,
        );
        if (
          persistence === "secure" &&
          (await this.secure.get(normalizedRef)) === normalizedCredential
        ) {
          await this.session.remove(normalizedRef);
          return "secure";
        }
      }
    } catch {
      // The session-only fallback is deliberately silent and never persists.
    }
    await this.session.set(normalizedRef, normalizedCredential);
    return "session";
  }

  public async remove(credentialRef: string): Promise<void> {
    const normalizedRef = normalizeCredentialRef(credentialRef);
    let capability: CredentialStoreCapability;
    try {
      capability = await this.secure.probe();
    } catch {
      throw new CredentialStoreUnavailableError();
    }
    if (!capability.securePersistence) {
      throw new CredentialStoreUnavailableError();
    }
    try {
      await this.secure.remove(normalizedRef);
      if ((await this.secure.get(normalizedRef)) !== undefined) {
        throw new CredentialStoreUnavailableError();
      }
      await this.session.remove(normalizedRef);
    } catch (error) {
      throw error instanceof CredentialStoreUnavailableError
        ? error
        : new CredentialStoreUnavailableError();
    }
  }
}
