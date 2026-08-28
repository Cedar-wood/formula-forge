import { normalizeCredentialRef } from "../../domain/credentials";
import { KeyedAsyncMutex } from "../concurrency/keyedAsyncMutex";

const credentialMutations = new KeyedAsyncMutex<string>();

/**
 * Serializes credential/profile mutations across every preferences window.
 * The lock is process-wide and keyed by the non-secret credential reference.
 */
export async function withFormulaCredentialMutation<Result>(
  credentialRef: string,
  operation: () => Promise<Result>,
  signal?: AbortSignal,
): Promise<Result> {
  const release = await credentialMutations.acquire(
    normalizeCredentialRef(credentialRef),
    signal,
  );
  try {
    return await operation();
  } finally {
    release();
  }
}
