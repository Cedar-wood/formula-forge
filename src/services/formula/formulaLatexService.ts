import { OperationCancelledError } from "../../utils/cancellation";
import {
  cleanFormulaLatex,
  FORMULA_PROMPT_VERSION,
  FormulaProviderError,
  OPENAI_COMPATIBLE_ADAPTER_ID,
  OpenAICompatibleFormulaAdapter,
  type ProviderProfile,
} from "./providers";

export const SILICONFLOW_FORMULA_MODEL = "Qwen/Qwen3.6-35B-A3B";
export const SILICONFLOW_CHAT_COMPLETIONS_URL =
  "https://api.siliconflow.cn/v1/chat/completions";
export const FORMULA_REQUEST_TIMEOUT_MS = 120_000;

export type FormulaLatexErrorCode =
  | "http"
  | "invalid-response"
  | "missing-key"
  | "network"
  | "timeout";

export interface FormulaLatexRequestOptions {
  fetcher?: typeof fetch;
  signal?: AbortSignal;
  timeoutMs?: number;
}

/**
 * Legacy error facade retained while the existing reader and preference UI
 * migrate to FormulaProviderError.
 */
export class FormulaLatexServiceError extends Error {
  constructor(
    public readonly code: FormulaLatexErrorCode,
    public readonly status?: number,
  ) {
    super(code);
    this.name = "FormulaLatexServiceError";
  }
}

/**
 * Backwards-compatible SiliconFlow entry point. New code should resolve a
 * ProviderProfile and use FormulaProviderAdapter directly.
 */
export async function recognizeFormulaLatex(
  image: Uint8Array,
  apiKey: string,
  options: FormulaLatexRequestOptions = {},
): Promise<string> {
  const adapter = createLegacyAdapter(options.fetcher);
  try {
    const result = await adapter.recognize({
      credential: apiKey,
      image,
      profile: createLegacyProfile(options.timeoutMs),
      signal: options.signal,
    });
    return result.latex;
  } catch (error) {
    throw toLegacyError(error);
  }
}

export async function validateSiliconFlowApiKey(
  apiKey: string,
  options: FormulaLatexRequestOptions = {},
): Promise<void> {
  const adapter = createLegacyAdapter(options.fetcher);
  try {
    await adapter.validateProfile({
      credential: apiKey,
      profile: createLegacyProfile(options.timeoutMs),
      signal: options.signal,
    });
  } catch (error) {
    throw toLegacyError(error);
  }
}

export function cleanLatexResponse(value: string): string {
  return cleanFormulaLatex(value);
}

function createLegacyAdapter(
  fetcher?: typeof fetch,
): OpenAICompatibleFormulaAdapter {
  return new OpenAICompatibleFormulaAdapter({
    fetcher,
    includeSiliconFlowThinkingControl: true,
  });
}

function createLegacyProfile(timeoutMs?: number): ProviderProfile {
  return {
    adapterId: OPENAI_COMPATIBLE_ADAPTER_ID,
    concurrency: 1,
    credentialRef: "legacy:siliconflow",
    displayName: "SiliconFlow",
    endpoint: SILICONFLOW_CHAT_COMPLETIONS_URL,
    id: "legacy-siliconflow",
    model: SILICONFLOW_FORMULA_MODEL,
    promptVersion: FORMULA_PROMPT_VERSION,
    roles: ["recognition", "review"],
    schemaVersion: 1,
    timeoutMs: timeoutMs ?? FORMULA_REQUEST_TIMEOUT_MS,
  };
}

function toLegacyError(error: unknown): Error {
  if (error instanceof OperationCancelledError) return error;
  if (!(error instanceof FormulaProviderError)) {
    return new FormulaLatexServiceError("network");
  }
  switch (error.code) {
    case "missing-credential":
      return new FormulaLatexServiceError("missing-key");
    case "invalid-response":
    case "content-filtered":
      return new FormulaLatexServiceError("invalid-response");
    case "timeout":
      return new FormulaLatexServiceError("timeout");
    case "network":
      return new FormulaLatexServiceError("network");
    case "authentication":
    case "http":
    case "invalid-profile":
    case "rate-limit":
    case "redirect-blocked":
    case "unavailable":
    case "unsupported-capability":
      return new FormulaLatexServiceError("http", error.status);
  }
}
