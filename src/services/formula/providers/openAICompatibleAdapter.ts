import { FormulaProviderError } from "./errors";
import {
  cleanFormulaLatex,
  createReviewPrompt,
  FORMULA_RECOGNITION_PROMPT,
  imageAsDataURL,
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

export const OPENAI_COMPATIBLE_ADAPTER_ID = "openai-compatible";
const DEFAULT_PROFILE_VALIDATION_MAX_TOKENS = 2;
const DEEPSEEK_PROFILE_VALIDATION_MAX_TOKENS = 16;

export interface OpenAICompatibleAdapterOptions extends ProviderTransportOptions {
  /** Internal compatibility switch for the pre-profile SiliconFlow wrapper. */
  includeSiliconFlowThinkingControl?: boolean;
}

export class OpenAICompatibleFormulaAdapter implements FormulaProviderAdapter {
  public readonly apiVersion = FORMULA_PROVIDER_ADAPTER_VERSION;
  public readonly adapterId = OPENAI_COMPATIBLE_ADAPTER_ID;
  private readonly includeThinkingControl: boolean;
  private readonly transport: ProviderTransport;

  constructor(options: OpenAICompatibleAdapterOptions = {}) {
    this.transport = new ProviderTransport({ fetcher: options.fetcher });
    this.includeThinkingControl =
      options.includeSiliconFlowThinkingControl === true;
  }

  public async validateProfile(
    input: ProviderValidationRequest,
  ): Promise<ProfileValidation> {
    const { endpoint, credential } = this.prepare(
      input.profile,
      input.credential,
    );
    const result = await this.transport.postJSON({
      body: this.createPayload(
        input.profile.model,
        isDeepSeekEndpoint(endpoint)
          ? DEEPSEEK_PROFILE_VALIDATION_MAX_TOKENS
          : DEFAULT_PROFILE_VALIDATION_MAX_TOKENS,
        [{ content: "Reply with OK only.", role: "user" }],
        endpoint,
      ),
      endpoint,
      headers: createHeaders(credential),
      signal: input.signal,
      timeoutMs: input.profile.timeoutMs,
    });
    const response = parseOpenAIResponse(result.payload, result.response);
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
    const result = await this.transport.postJSON({
      body: this.createPayload(
        input.profile.model,
        1_024,
        [
          {
            content: [
              { text: FORMULA_RECOGNITION_PROMPT, type: "text" },
              {
                image_url: {
                  url: imageAsDataURL(input.image, input.imageMimeType),
                },
                type: "image_url",
              },
            ],
            role: "user",
          },
        ],
        endpoint,
      ),
      endpoint,
      headers: createHeaders(credential),
      signal: input.signal,
      timeoutMs: input.profile.timeoutMs,
    });
    const response = parseOpenAIResponse(result.payload, result.response);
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
    const result = await this.transport.postJSON({
      body: this.createPayload(
        input.profile.model,
        1_024,
        [
          {
            content: [
              {
                text: createReviewPrompt(input.candidateLatex),
                type: "text",
              },
              {
                image_url: {
                  url: imageAsDataURL(input.image, input.imageMimeType),
                },
                type: "image_url",
              },
            ],
            role: "user",
          },
        ],
        endpoint,
      ),
      endpoint,
      headers: createHeaders(credential),
      signal: input.signal,
      timeoutMs: input.profile.timeoutMs,
    });
    const response = parseOpenAIResponse(result.payload, result.response);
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

  private createPayload(
    model: string,
    maxTokens: number,
    messages: unknown[],
    endpoint: URL,
  ): Record<string, unknown> {
    return {
      ...(this.includeThinkingControl ? { enable_thinking: false } : {}),
      max_tokens: maxTokens,
      messages,
      model,
      stream: false,
      temperature: 0,
      ...(isDeepSeekEndpoint(endpoint)
        ? { thinking: { type: "disabled" } }
        : {}),
    };
  }
}

function isDeepSeekEndpoint(endpoint: URL): boolean {
  return (
    endpoint.protocol === "https:" &&
    endpoint.hostname.toLowerCase() === "api.deepseek.com"
  );
}

interface OpenAIResponse {
  text: string;
  finishReason: string;
  providerRequestId?: string;
  usage?: ProviderUsage;
}

function parseOpenAIResponse(
  payload: unknown,
  rawResponse: Response,
): OpenAIResponse {
  if (!isObject(payload) || !Array.isArray(payload.choices)) {
    throw new FormulaProviderError("invalid-response");
  }
  const first = payload.choices[0];
  if (!isObject(first) || !isObject(first.message)) {
    throw new FormulaProviderError("invalid-response");
  }
  const finishReason =
    typeof first.finish_reason === "string" ? first.finish_reason : "stop";
  if (finishReason === "content_filter") {
    throw new FormulaProviderError("content-filtered");
  }
  if (finishReason !== "stop") {
    throw new FormulaProviderError("invalid-response");
  }
  const text = extractOpenAIText(first.message.content);
  if (text === undefined) {
    throw new FormulaProviderError("invalid-response");
  }
  const usage = isObject(payload.usage)
    ? parseUsage(
        payload.usage.prompt_tokens,
        payload.usage.completion_tokens,
        payload.usage.total_tokens,
      )
    : undefined;
  const providerRequestId = readRequestId(payload, rawResponse);
  return {
    finishReason,
    text,
    ...(providerRequestId ? { providerRequestId } : {}),
    ...(usage ? { usage } : {}),
  };
}

function extractOpenAIText(value: unknown): string | undefined {
  if (typeof value === "string") return value;
  if (!Array.isArray(value)) return undefined;
  const parts: string[] = [];
  for (const part of value) {
    if (
      !isObject(part) ||
      part.type !== "text" ||
      typeof part.text !== "string"
    ) {
      return undefined;
    }
    parts.push(part.text);
  }
  return parts.join("\n");
}

function createHeaders(credential: string): Record<string, string> {
  return {
    Authorization: `Bearer ${credential}`,
    "Content-Type": "application/json",
  };
}

function readRequestId(
  payload: Record<string, unknown>,
  response: Response,
): string | undefined {
  const value =
    response.headers.get("x-request-id") ??
    response.headers.get("request-id") ??
    (typeof payload.id === "string" ? payload.id : undefined);
  if (!value) return undefined;
  const normalized = value.trim();
  return normalized && normalized.length <= 200 && !normalized.includes("\0")
    ? normalized
    : undefined;
}
