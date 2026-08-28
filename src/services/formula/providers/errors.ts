export type FormulaProviderErrorCode =
  | "authentication"
  | "content-filtered"
  | "http"
  | "invalid-profile"
  | "invalid-response"
  | "missing-credential"
  | "network"
  | "rate-limit"
  | "redirect-blocked"
  | "timeout"
  | "unavailable"
  | "unsupported-capability";

export interface FormulaProviderErrorDetails {
  status?: number;
  retryAfterMs?: number;
}

const ERROR_MESSAGES: Record<FormulaProviderErrorCode, string> = {
  authentication: "Provider authentication failed",
  "content-filtered": "Provider declined to return formula content",
  http: "Provider request failed",
  "invalid-profile": "Provider profile is invalid",
  "invalid-response": "Provider returned an invalid response",
  "missing-credential": "Provider credential is missing",
  network: "Provider network request failed",
  "rate-limit": "Provider rate limit was reached",
  "redirect-blocked": "Provider redirect was blocked",
  timeout: "Provider request timed out",
  unavailable: "Provider is temporarily unavailable",
  "unsupported-capability": "Provider profile does not enable this capability",
};

export function isFormulaProviderErrorCode(
  value: unknown,
): value is FormulaProviderErrorCode {
  return (
    typeof value === "string" &&
    Object.prototype.hasOwnProperty.call(ERROR_MESSAGES, value)
  );
}

export function getFormulaProviderErrorMessage(
  code: FormulaProviderErrorCode,
): string {
  return ERROR_MESSAGES[code];
}

/** A stable, redacted error that never includes response bodies or credentials. */
export class FormulaProviderError extends Error {
  public readonly status?: number;
  public readonly retryAfterMs?: number;

  constructor(
    public readonly code: FormulaProviderErrorCode,
    details: FormulaProviderErrorDetails = {},
  ) {
    super(getFormulaProviderErrorMessage(code));
    this.name = "FormulaProviderError";
    this.status = details.status;
    this.retryAfterMs = details.retryAfterMs;
  }
}
