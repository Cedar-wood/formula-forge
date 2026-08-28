import { FormulaProviderError } from "./errors";
import {
  cleanFormulaLatex,
  createReviewPrompt,
  FORMULA_RECOGNITION_PROMPT,
  imageAsBase64,
  isObject,
  parseReviewOutput,
  parseUsage,
  requireCredential,
  validateProfile,
} from "./shared";
import { ProviderTransport, type ProviderTransportOptions } from "./transport";
import {
  FORMULA_PROVIDER_ADAPTER_VERSION,
  type FormulaProviderAdapter,
  type ProfileValidation,
  type ProviderProfile,
  type ProviderUsage,
  type ProviderValidationRequest,
  type RecognitionOutput,
  type RecognitionRequest,
  type ReviewOutput,
  type ReviewRequest,
} from "./types";

export const ANTHROPIC_ADAPTER_ID = "anthropic";
export const ANTHROPIC_API_VERSION = "2023-06-01";

export class AnthropicFormulaAdapter implements FormulaProviderAdapter {
  public readonly apiVersion = FORMULA_PROVIDER_ADAPTER_VERSION;
  public readonly adapterId = ANTHROPIC_ADAPTER_ID;
  private readonly transport: ProviderTransport;

  constructor(options: ProviderTransportOptions = {}) {
    this.transport = new ProviderTransport(options);
  }

  public async validateProfile(
    input: ProviderValidationRequest,
  ): Promise<ProfileValidation> {
    const { endpoint, credential } = this.prepare(
      input.profile,
      input.credential,
    );
    const result = await this.transport.postJSON({
      body: createPayload(input.profile.model, 2, [
        { content: "Reply with OK only.", role: "user" },
      ]),
      endpoint,
      headers: createHeaders(credential),
      signal: input.signal,
      timeoutMs: input.profile.timeoutMs,
    });
    const response = parseAnthropicResponse(result.payload, result.response);
    if (!response.text.trim()) {
      throw new FormulaProviderError("invalid-response");
    }
    return {
      adapterId: this.adapterId,
      latencyMs: result.latencyMs,
      model: input.profile.model,
      ...(response.usage ? { usage: response.usage } : {}),
      valid: true,
    };
  }

  public async recognize(
    input: RecognitionRequest,
  ): Promise<RecognitionOutput> {
    const { endpoint, credential } = this.prepare(
      input.profile,
      input.credential,
      "recognition",
    );
    const mediaType = input.imageMimeType ?? "image/png";
    const result = await this.transport.postJSON({
      body: createPayload(input.profile.model, 1_024, [
        {
          content: [
            { text: FORMULA_RECOGNITION_PROMPT, type: "text" },
            {
              source: {
                data: imageAsBase64(input.image, mediaType),
                media_type: mediaType,
                type: "base64",
              },
              type: "image",
            },
          ],
          role: "user",
        },
      ]),
      endpoint,
      headers: createHeaders(credential),
      signal: input.signal,
      timeoutMs: input.profile.timeoutMs,
    });
    const response = parseAnthropicResponse(result.payload, result.response);
    return {
      finishReason: response.finishReason,
      latex: cleanFormulaLatex(response.text),
      latencyMs: result.latencyMs,
      ...(response.providerRequestId
        ? { providerRequestId: response.providerRequestId }
        : {}),
      ...(response.usage ? { usage: response.usage } : {}),
    };
  }

  public async review(input: ReviewRequest): Promise<ReviewOutput> {
    const { endpoint, credential } = this.prepare(
      input.profile,
      input.credential,
      "review",
    );
    const mediaType = input.imageMimeType ?? "image/png";
    const result = await this.transport.postJSON({
      body: createPayload(input.profile.model, 1_024, [
        {
          content: [
            { text: createReviewPrompt(input.candidateLatex), type: "text" },
            {
              source: {
                data: imageAsBase64(input.image, mediaType),
                media_type: mediaType,
                type: "base64",
              },
              type: "image",
            },
          ],
          role: "user",
        },
      ]),
      endpoint,
      headers: createHeaders(credential),
      signal: input.signal,
      timeoutMs: input.profile.timeoutMs,
    });
    const response = parseAnthropicResponse(result.payload, result.response);
    return parseReviewOutput(response.text, {
      finishReason: response.finishReason,
      latencyMs: result.latencyMs,
      ...(response.providerRequestId
        ? { providerRequestId: response.providerRequestId }
        : {}),
      ...(response.usage ? { usage: response.usage } : {}),
    });
  }

  private prepare(
    profile: ProviderProfile,
    credentialValue: string,
    role?: "recognition" | "review",
  ): { credential: string; endpoint: URL } {
    return {
      credential: requireCredential(credentialValue),
      endpoint: validateProfile(profile, this.adapterId, role),
    };
  }
}

interface AnthropicResponse {
  text: string;
  finishReason: string;
  providerRequestId?: string;
  usage?: ProviderUsage;
}

function parseAnthropicResponse(
  payload: unknown,
  rawResponse: Response,
): AnthropicResponse {
  if (!isObject(payload) || !Array.isArray(payload.content)) {
    throw new FormulaProviderError("invalid-response");
  }
  const finishReason =
    typeof payload.stop_reason === "string" ? payload.stop_reason : "end_turn";
  if (finishReason === "refusal") {
    throw new FormulaProviderError("content-filtered");
  }
  if (finishReason !== "end_turn" && finishReason !== "stop_sequence") {
    throw new FormulaProviderError("invalid-response");
  }
  const textParts: string[] = [];
  for (const block of payload.content) {
    if (
      !isObject(block) ||
      block.type !== "text" ||
      typeof block.text !== "string"
    ) {
      throw new FormulaProviderError("invalid-response");
    }
    textParts.push(block.text);
  }
  const usage = isObject(payload.usage)
    ? parseUsage(payload.usage.input_tokens, payload.usage.output_tokens)
    : undefined;
  const providerRequestId = readRequestId(payload, rawResponse);
  return {
    finishReason,
    text: textParts.join("\n"),
    ...(providerRequestId ? { providerRequestId } : {}),
    ...(usage ? { usage } : {}),
  };
}

function createPayload(
  model: string,
  maxTokens: number,
  messages: unknown[],
): Record<string, unknown> {
  return {
    max_tokens: maxTokens,
    messages,
    model,
    temperature: 0,
  };
}

function createHeaders(credential: string): Record<string, string> {
  return {
    "anthropic-version": ANTHROPIC_API_VERSION,
    "Content-Type": "application/json",
    "x-api-key": credential,
  };
}

function readRequestId(
  payload: Record<string, unknown>,
  response: Response,
): string | undefined {
  const value =
    response.headers.get("request-id") ??
    response.headers.get("x-request-id") ??
    (typeof payload.id === "string" ? payload.id : undefined);
  if (!value) return undefined;
  const normalized = value.trim();
  return normalized && normalized.length <= 200 && !normalized.includes("\0")
    ? normalized
    : undefined;
}
