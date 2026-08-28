import {
  CredentialStoreUnavailableError,
  normalizeCredential,
  normalizeCredentialRef,
  type CredentialPersistence,
  type CredentialStore,
  type CredentialStoreCapability,
} from "../../domain/credentials";
import {
  FORMULA_FORGE_CREDENTIAL_ORIGIN,
  FORMULA_FORGE_CREDENTIAL_REALM,
} from "../../utils/persistenceNamespace";

const CREDENTIAL_ORIGIN = FORMULA_FORGE_CREDENTIAL_ORIGIN;
const CREDENTIAL_REALM = FORMULA_FORGE_CREDENTIAL_REALM;

export interface ZoteroLoginRecord {
  username: string;
  password: string;
}

export interface ZoteroLoginBackend {
  initializationPromise?: Promise<unknown>;
  findLogins(
    origin: string,
    formActionOrigin: string | null,
    httpRealm: string,
  ): ZoteroLoginRecord[];
  createLogin(
    origin: string,
    formActionOrigin: string | null,
    httpRealm: string,
    username: string,
    password: string,
  ): ZoteroLoginRecord;
  addLogin(login: ZoteroLoginRecord): unknown | Promise<unknown>;
  modifyLogin(
    oldLogin: ZoteroLoginRecord,
    newLogin: ZoteroLoginRecord,
  ): unknown | Promise<unknown>;
  removeLogin(login: ZoteroLoginRecord): unknown | Promise<unknown>;
}

export class ZoteroSecureCredentialStore implements CredentialStore {
  constructor(private readonly backend = createDefaultBackend()) {}

  public async probe(): Promise<CredentialStoreCapability> {
    if (!this.backend) return { securePersistence: false };
    try {
      await this.backend.initializationPromise;
      this.backend.findLogins(CREDENTIAL_ORIGIN, null, CREDENTIAL_REALM);
      return { securePersistence: true };
    } catch {
      return { securePersistence: false };
    }
  }

  public async get(credentialRef: string): Promise<string | undefined> {
    const backend = await this.requireBackend();
    const matches = findCredentialLogins(
      backend,
      normalizeCredentialRef(credentialRef),
    );
    return matches[matches.length - 1]?.password;
  }

  public async getPersistence(
    credentialRef: string,
  ): Promise<CredentialPersistence | undefined> {
    return (await this.get(credentialRef)) === undefined ? undefined : "secure";
  }

  public async set(
    credentialRef: string,
    credential: string,
  ): Promise<CredentialPersistence> {
    const backend = await this.requireBackend();
    const normalizedRef = normalizeCredentialRef(credentialRef);
    const normalizedCredential = normalizeCredential(credential);
    const matches = findCredentialLogins(backend, normalizedRef);
    const replacement = backend.createLogin(
      CREDENTIAL_ORIGIN,
      null,
      CREDENTIAL_REALM,
      normalizedRef,
      normalizedCredential,
    );
    if (matches.length > 0) {
      await backend.modifyLogin(matches[0], replacement);
      for (const duplicate of matches.slice(1)) {
        await backend.removeLogin(duplicate);
      }
    } else {
      await backend.addLogin(replacement);
    }
    if ((await this.get(normalizedRef)) !== normalizedCredential) {
      throw new CredentialStoreUnavailableError();
    }
    return "secure";
  }

  public async remove(credentialRef: string): Promise<void> {
    const backend = await this.requireBackend();
    for (const login of findCredentialLogins(
      backend,
      normalizeCredentialRef(credentialRef),
    )) {
      await backend.removeLogin(login);
    }
  }

  private async requireBackend(): Promise<ZoteroLoginBackend> {
    if (!this.backend || !(await this.probe()).securePersistence) {
      throw new CredentialStoreUnavailableError();
    }
    return this.backend;
  }
}

function findCredentialLogins(
  backend: ZoteroLoginBackend,
  credentialRef: string,
): ZoteroLoginRecord[] {
  return backend
    .findLogins(CREDENTIAL_ORIGIN, null, CREDENTIAL_REALM)
    .filter(({ username }) => username === credentialRef);
}

function createDefaultBackend(): ZoteroLoginBackend | undefined {
  try {
    const manager = Services.logins;
    const LoginInfo = Components.Constructor(
      "@mozilla.org/login-manager/loginInfo;1",
      "nsILoginInfo",
      "init",
    );
    return {
      initializationPromise: manager.initializationPromise,
      findLogins: (origin, formActionOrigin, httpRealm) =>
        manager.findLogins(
          origin,
          formActionOrigin as unknown as string,
          httpRealm,
        ),
      createLogin: (origin, formActionOrigin, httpRealm, username, password) =>
        new LoginInfo(
          origin,
          formActionOrigin,
          httpRealm,
          username,
          password,
          "",
          "",
        ),
      addLogin: (login) =>
        typeof manager.addLoginAsync === "function"
          ? manager.addLoginAsync(login as nsILoginInfo)
          : manager.addLogin(login as nsILoginInfo),
      modifyLogin: (oldLogin, newLogin) =>
        manager.modifyLogin(oldLogin as nsILoginInfo, newLogin as nsILoginInfo),
      removeLogin: (login) => manager.removeLogin(login as nsILoginInfo),
    };
  } catch {
    return undefined;
  }
}
