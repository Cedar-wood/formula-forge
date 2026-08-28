import * as assert from "node:assert/strict";
import test from "node:test";
import type {
  CredentialPersistence,
  CredentialStore,
  CredentialStoreCapability,
} from "../src/domain/credentials";
import {
  createFormulaProviderConfiguration,
  importLegacySiliconFlowConfiguration,
  type LegacyFormulaPreferenceIO,
} from "../src/services/formula/formulaProviderConfiguration";
import {
  FallbackCredentialStore,
  MemoryCredentialStore,
} from "../src/services/formula/credentialStore";
import {
  ProviderProfileRepository,
  type ProviderProfilePreferenceIO,
} from "../src/services/formula/providerProfileRepository";
import {
  FORMULA_PROMPT_VERSION,
  OPENAI_COMPATIBLE_ADAPTER_ID,
  type ProviderProfile,
} from "../src/services/formula/providers";
import {
  ZoteroSecureCredentialStore,
  type ZoteroLoginBackend,
  type ZoteroLoginRecord,
} from "../src/platform/zotero/formulaCredentialStore";

test("ProviderProfileRepository persists compact metadata without credential fields", () => {
  const memory = preferenceMemory();
  const repository = new ProviderProfileRepository(memory.io);
  const unsafe = {
    ...profile(),
    apiKey: "must-not-be-persisted",
    headers: { Authorization: "must-not-be-persisted" },
  } as ProviderProfile;

  repository.upsert(unsafe);
  repository.setActive(unsafe.id);
  repository.setValidated(unsafe.id);

  assert.equal(
    memory.values.profiles?.includes("must-not-be-persisted"),
    false,
  );
  assert.equal(memory.values.profiles?.includes("apiKey"), false);
  assert.deepEqual(repository.getActive(), profile());
  assert.equal(repository.getValidatedProfileID(), unsafe.id);

  repository.upsert({ ...profile(), model: "changed-model" });
  assert.equal(repository.getValidatedProfileID(), undefined);
});

test("FallbackCredentialStore uses secure persistence when available", async () => {
  const secure = new FakeCredentialStore(true);
  const fallback = new FallbackCredentialStore(
    secure,
    new MemoryCredentialStore(),
  );

  assert.equal(
    await fallback.set("formula-provider:test", " secret "),
    "secure",
  );
  assert.equal(await fallback.get("formula-provider:test"), "secret");
  assert.deepEqual(await fallback.probe(), { securePersistence: true });
});

test("FallbackCredentialStore keeps new credentials in session memory when secure storage is unavailable", async () => {
  const secure = new FakeCredentialStore(false);
  const fallback = new FallbackCredentialStore(
    secure,
    new MemoryCredentialStore(),
  );

  assert.equal(
    await fallback.set("formula-provider:test", "secret"),
    "session",
  );
  assert.equal(await fallback.get("formula-provider:test"), "secret");
  assert.equal(secure.values.size, 0);
  assert.deepEqual(await fallback.probe(), { securePersistence: false });
});

test("FallbackCredentialStore does not claim deletion while secure storage is unavailable", async () => {
  const fallback = new FallbackCredentialStore(
    new FakeCredentialStore(false),
    new MemoryCredentialStore(),
  );

  await fallback.set("formula-provider:test", "secret");
  await assert.rejects(
    fallback.remove("formula-provider:test"),
    /Secure credential storage is unavailable/,
  );

  assert.equal(await fallback.get("formula-provider:test"), "secret");
});

test("FallbackCredentialStore refuses to hide a secure removal failure", async () => {
  const secure = new FakeCredentialStore(true);
  await secure.set("formula-provider:test", "secret");
  secure.remove = async () => {
    throw new Error("locked login database");
  };
  const fallback = new FallbackCredentialStore(
    secure,
    new MemoryCredentialStore(),
  );

  await assert.rejects(
    fallback.remove("formula-provider:test"),
    /Secure credential storage is unavailable/,
  );
  assert.equal(secure.values.get("formula-provider:test"), "secret");
});

test("ZoteroSecureCredentialStore uses a Formula Forge-only login namespace", async () => {
  const logins: ZoteroLoginRecord[] = [];
  const legacyLogins: ZoteroLoginRecord[] = [
    { password: "original-add-on-secret", username: "formula-provider:test" },
  ];
  const namespaceRequests: Array<{ origin: string; realm: string }> = [];
  let addCalls = 0;
  let removeCalls = 0;
  const backend: ZoteroLoginBackend = {
    addLogin: (login) => {
      addCalls += 1;
      logins.push(login);
    },
    createLogin: (origin, _action, realm, username, password) => {
      assert.equal(origin, "https://formula-forge.invalid");
      assert.equal(realm, "formula-forge-formula-providers");
      return { password, username };
    },
    findLogins: (origin, _action, realm) => {
      namespaceRequests.push({ origin, realm });
      if (
        origin === "https://zotero-figure.invalid" &&
        realm === "zotero-figure-formula-providers"
      ) {
        return [...legacyLogins];
      }
      if (
        origin === "https://formula-forge.invalid" &&
        realm === "formula-forge-formula-providers"
      ) {
        return [...logins];
      }
      return [];
    },
    initializationPromise: Promise.resolve(),
    modifyLogin: (oldLogin, newLogin) => {
      const index = logins.indexOf(oldLogin);
      logins[index] = newLogin;
    },
    removeLogin: (login) => {
      removeCalls += 1;
      logins.splice(logins.indexOf(login), 1);
    },
  };
  const store = new ZoteroSecureCredentialStore(backend);

  assert.deepEqual(await store.probe(), { securePersistence: true });
  assert.equal(addCalls, 1, "probe must perform a live write");
  assert.equal(removeCalls, 1, "probe must clean up its canary login");
  assert.equal(logins.length, 0);
  assert.deepEqual(await store.probe(), { securePersistence: true });
  assert.equal(addCalls, 1, "successful probe is cached for this process");
  assert.equal(
    await store.get("formula-provider:test"),
    undefined,
    "an original zotero-figure credential must not be imported implicitly",
  );
  assert.equal(await store.set("formula-provider:test", "first"), "secure");
  assert.equal(await store.get("formula-provider:test"), "first");
  assert.equal(await store.set("formula-provider:test", "second"), "secure");
  assert.equal(await store.get("formula-provider:test"), "second");
  assert.equal(logins.length, 1);
  await store.remove("formula-provider:test");
  assert.equal(await store.get("formula-provider:test"), undefined);
  assert.equal(legacyLogins[0]?.password, "original-add-on-secret");
  assert.equal(
    namespaceRequests.every(
      ({ origin, realm }) =>
        origin === "https://formula-forge.invalid" &&
        realm === "formula-forge-formula-providers",
    ),
    true,
  );
});

test("explicit legacy import copies source values without disabling the upstream add-on", async () => {
  for (const secure of [true, false]) {
    const memory = preferenceMemory();
    const repository = new ProviderProfileRepository(memory.io);
    const credentials = secure
      ? new FakeCredentialStore(true)
      : new MemoryCredentialStore();
    const legacy = legacyPreferences("legacy-key", true);
    const configuration = createFormulaProviderConfiguration({
      credentials,
      profiles: repository,
    });

    const result = await importLegacySiliconFlowConfiguration(
      configuration,
      legacy.io,
    );

    assert.equal(result.persistence, secure ? "secure" : "session");
    assert.equal(result.migrated, secure);
    assert.equal(repository.getActive()?.displayName, "SiliconFlow");
    assert.equal(legacy.state.keyCleared, false);
    assert.equal(legacy.state.validationCleared, false);
    assert.equal(
      repository.getValidatedProfileID(),
      secure ? "legacy-siliconflow" : undefined,
    );
  }
});

test("explicit legacy import removes source values only in user-selected move mode", async () => {
  const memory = preferenceMemory();
  const legacy = legacyPreferences("legacy-key", true);
  const configuration = createFormulaProviderConfiguration({
    credentials: new FakeCredentialStore(true),
    profiles: new ProviderProfileRepository(memory.io),
  });

  const result = await importLegacySiliconFlowConfiguration(
    configuration,
    legacy.io,
    { removeSource: true },
  );

  assert.equal(result.migrated, true);
  assert.equal(legacy.state.keyCleared, true);
  assert.equal(legacy.state.validationCleared, true);
});

class FakeCredentialStore implements CredentialStore {
  public readonly values = new Map<string, string>();

  constructor(private readonly secure: boolean) {}

  public async probe(): Promise<CredentialStoreCapability> {
    return { securePersistence: this.secure };
  }

  public async get(credentialRef: string): Promise<string | undefined> {
    return this.values.get(credentialRef);
  }

  public async getPersistence(
    credentialRef: string,
  ): Promise<CredentialPersistence | undefined> {
    return this.values.has(credentialRef) ? "secure" : undefined;
  }

  public async set(
    credentialRef: string,
    credential: string,
  ): Promise<CredentialPersistence> {
    if (!this.secure) throw new Error("unavailable");
    this.values.set(credentialRef, credential.trim());
    return "secure";
  }

  public async remove(credentialRef: string): Promise<void> {
    this.values.delete(credentialRef);
  }
}

function profile(): ProviderProfile {
  return {
    adapterId: OPENAI_COMPATIBLE_ADAPTER_ID,
    concurrency: 1,
    credentialRef: "formula-provider:test",
    displayName: "Test profile",
    endpoint: "https://models.example/v1/chat/completions",
    id: "test-profile",
    model: "formula-model",
    promptVersion: FORMULA_PROMPT_VERSION,
    roles: ["recognition", "review"],
    schemaVersion: 1,
    timeoutMs: 120_000,
  };
}

function preferenceMemory(): {
  io: ProviderProfilePreferenceIO;
  values: {
    active?: string;
    profiles?: string;
    validated?: string;
  };
} {
  const values: {
    active?: string;
    profiles?: string;
    validated?: string;
  } = {};
  return {
    io: {
      getActiveProfileID: () => values.active,
      getProfiles: () => values.profiles,
      getValidatedProfileID: () => values.validated,
      setActiveProfileID: (value) => {
        values.active = value;
      },
      setProfiles: (value) => {
        values.profiles = value;
      },
      setValidatedProfileID: (value) => {
        values.validated = value;
      },
    },
    values,
  };
}

function legacyPreferences(
  key: string,
  validated: boolean,
): {
  io: LegacyFormulaPreferenceIO;
  state: { keyCleared: boolean; validationCleared: boolean };
} {
  const state = { keyCleared: false, validationCleared: false };
  return {
    io: {
      clearKey: () => {
        state.keyCleared = true;
      },
      clearValidated: () => {
        state.validationCleared = true;
      },
      getKey: () => key,
      getValidated: () => validated,
    },
    state,
  };
}
