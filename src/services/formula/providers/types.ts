export const FORMULA_PROVIDER_ADAPTER_VERSION = 1 as const;
export const FORMULA_PROVIDER_PROFILE_VERSION = 1 as const;

export type FormulaProviderRole = "recognition" | "review";
export type FormulaImageMimeType =
  | "image/gif"
  | "image/jpeg"
  | "image/png"
  | "image/webp";

export interface ProviderProfile {
  schemaVersion: typeof FORMULA_PROVIDER_PROFILE_VERSION;
  id: string;
  displayName: string;
  adapterId: string;
  endpoint: string;
  model: string;
  credentialRef: string;
  roles: readonly FormulaProviderRole[];
  timeoutMs: number;
  concurrency: number;
  promptVersion: string;
}

export interface ProviderUsage {
  inputTokens?: number;
  outputTokens?: number;
  totalTokens?: number;
}

export interface ProfileValidation {
  valid: true;
  adapterId: string;
  model: string;
  latencyMs: number;
  usage?: ProviderUsage;
}

export interface ProviderValidationRequest {
  profile: ProviderProfile;
  credential: string;
  signal?: AbortSignal;
}

export interface RecognitionRequest extends ProviderValidationRequest {
  image: Uint8Array;
  imageMimeType?: FormulaImageMimeType;
}

export interface RecognitionOutput {
  latex: string;
  latencyMs: number;
  usage?: ProviderUsage;
  providerRequestId?: string;
  finishReason?: string;
}

export interface ReviewRequest extends RecognitionRequest {
  candidateLatex: string;
}

export type FormulaReviewVerdict = "accept" | "reject" | "abstain" | "revise";

export interface ReviewOutput {
  verdict: FormulaReviewVerdict;
  revisedLatex?: string;
  reason?: string;
  latencyMs: number;
  usage?: ProviderUsage;
  providerRequestId?: string;
  finishReason?: string;
}

/**
 * Versioned service-provider interface. Credentials are resolved by the host
 * immediately before a call and are never part of a persisted profile.
 */
export interface FormulaProviderAdapter {
  readonly apiVersion: typeof FORMULA_PROVIDER_ADAPTER_VERSION;
  readonly adapterId: string;
  validateProfile(input: ProviderValidationRequest): Promise<ProfileValidation>;
  recognize(input: RecognitionRequest): Promise<RecognitionOutput>;
  review(input: ReviewRequest): Promise<ReviewOutput>;
}
