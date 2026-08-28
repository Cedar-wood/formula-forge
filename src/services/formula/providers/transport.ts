import {
  OperationCancelledError,
  throwIfAborted,
} from "../../../utils/cancellation";
import { FormulaProviderError } from "./errors";
import { validateProviderEndpoint } from "./shared";

const MAX_REDIRECTS = 3;
const MAX_RESPONSE_CHARS = 1_000_000;

export interface ProviderTransportOptions {
  fetcher?: typeof fetch;
}

export interface ProviderJSONRequest {
  endpoint: URL;
  headers: Readonly<Record<string, string>>;
  body: unknown;
  signal?: AbortSignal;
  timeoutMs: number;
}

export interface ProviderJSONResponse {
  payload: unknown;
  response: Response;
  latencyMs: number;
}

export class ProviderTransport {
  private readonly fetcher: typeof fetch;

  constructor(options: ProviderTransportOptions = {}) {
    this.fetcher = options.fetcher ?? fetch;
  }

  public async postJSON(
    request: ProviderJSONRequest,
  ): Promise<ProviderJSONResponse> {
    throwIfAborted(request.signal);
    const context = createRequestContext(request.signal, request.timeoutMs);
    const startedAt = Date.now();
    try {
      let endpoint = request.endpoint;
      const body = JSON.stringify(request.body);
      let response: Response | undefined;
      for (
        let redirectCount = 0;
        redirectCount <= MAX_REDIRECTS;
        redirectCount++
      ) {
        response = await this.fetcher(endpoint.href, {
          body,
          headers: { ...request.headers },
          method: "POST",
          redirect: "manual",
          signal: context.signal,
        });
        if (!isRedirect(response.status)) break;
        if (redirectCount === MAX_REDIRECTS) {
          throw new FormulaProviderError("redirect-blocked", {
            status: response.status,
          });
        }
        const location = response.headers.get("Location");
        if (!location) {
          throw new FormulaProviderError("redirect-blocked", {
            status: response.status,
          });
        }
        let redirected: URL;
        try {
          redirected = validateProviderEndpoint(
            new URL(location, endpoint).href,
          );
        } catch {
          throw new FormulaProviderError("redirect-blocked", {
            status: response.status,
          });
        }
        // Never replay credentials or formula images to another origin.
        if (redirected.origin !== endpoint.origin) {
          throw new FormulaProviderError("redirect-blocked", {
            status: response.status,
          });
        }
        endpoint = redirected;
      }
      if (!response) throw new FormulaProviderError("network");
      if (!response.ok) throwForHTTPStatus(response);
      const contentLength = Number(response.headers.get("Content-Length"));
      if (
        Number.isFinite(contentLength) &&
        contentLength > MAX_RESPONSE_CHARS
      ) {
        throw new FormulaProviderError("invalid-response");
      }
      const source = await response.text();
      if (source.length > MAX_RESPONSE_CHARS) {
        throw new FormulaProviderError("invalid-response");
      }
      let payload: unknown;
      try {
        payload = JSON.parse(source) as unknown;
      } catch {
        throw new FormulaProviderError("invalid-response");
      }
      return { latencyMs: Date.now() - startedAt, payload, response };
    } catch (error) {
      if (request.signal?.aborted) throw new OperationCancelledError();
      if (context.timedOut) throw new FormulaProviderError("timeout");
      if (error instanceof FormulaProviderError) throw error;
      throw new FormulaProviderError("network");
    } finally {
      context.dispose();
    }
  }
}

interface RequestContext {
  dispose(): void;
  readonly signal: AbortSignal;
  readonly timedOut: boolean;
}

function createRequestContext(
  externalSignal: AbortSignal | undefined,
  timeoutMs: number,
): RequestContext {
  if (!Number.isFinite(timeoutMs) || timeoutMs <= 0) {
    throw new FormulaProviderError("invalid-profile");
  }
  const controller = new AbortController();
  let timedOut = false;
  const abort = () => controller.abort();
  externalSignal?.addEventListener("abort", abort, { once: true });
  const timeoutID = setTimeout(() => {
    timedOut = true;
    controller.abort();
  }, timeoutMs);
  return {
    dispose: () => {
      clearTimeout(timeoutID);
      externalSignal?.removeEventListener("abort", abort);
    },
    signal: controller.signal,
    get timedOut() {
      return timedOut;
    },
  };
}

function isRedirect(status: number): boolean {
  return status >= 300 && status <= 399;
}

function throwForHTTPStatus(response: Response): never {
  if (response.status === 401 || response.status === 403) {
    throw new FormulaProviderError("authentication", {
      status: response.status,
    });
  }
  const retryDetails = {
    retryAfterMs: parseRetryAfter(response.headers.get("Retry-After")),
    status: response.status,
  };
  if (response.status === 429) {
    throw new FormulaProviderError("rate-limit", retryDetails);
  }
  if (response.status === 503) {
    throw new FormulaProviderError("unavailable", retryDetails);
  }
  throw new FormulaProviderError("http", { status: response.status });
}

function parseRetryAfter(value: string | null): number | undefined {
  if (!value) return undefined;
  const seconds = Number(value);
  if (Number.isFinite(seconds) && seconds >= 0) {
    return Math.round(seconds * 1_000);
  }
  const timestamp = Date.parse(value);
  if (!Number.isFinite(timestamp)) return undefined;
  return Math.max(0, timestamp - Date.now());
}
