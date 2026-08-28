import * as assert from "node:assert/strict";
import test from "node:test";
import {
  ANTHROPIC_ADAPTER_ID,
  ANTHROPIC_API_VERSION,
  AnthropicFormulaAdapter,
  FORMULA_PROMPT_VERSION,
  FormulaProviderError,
  FormulaProviderRegistry,
  OPENAI_COMPATIBLE_ADAPTER_ID,
  OpenAICompatibleFormulaAdapter,
  type ProviderProfile,
} from "../src/services/formula/providers";
import { OperationCancelledError } from "../src/utils/cancellation";

test("OpenAI-compatible recognition sends a redacted standard request and reports usage", async () => {
  let requestURL = "";
  let requestInit: RequestInit | undefined;
  const adapter = new OpenAICompatibleFormulaAdapter({
    fetcher: (async (url, init) => {
      requestURL = String(url);
      requestInit = init;
      return jsonResponse(
        {
          choices: [
            {
              finish_reason: "stop",
              message: { content: "```latex\n$$x_1^2$$\n```" },
            },
          ],
          id: "body-request-id",
          usage: {
            completion_tokens: 5,
            prompt_tokens: 7,
            total_tokens: 12,
          },
        },
        200,
        { "x-request-id": "header-request-id" },
      );
    }) as typeof fetch,
  });

  const result = await adapter.recognize({
    credential: " openai-secret ",
    image: Uint8Array.of(1, 2, 3),
    profile: profile(OPENAI_COMPATIBLE_ADAPTER_ID),
  });

  assert.equal(result.latex, "x_1^2");
  assert.equal(result.providerRequestId, "header-request-id");
  assert.deepEqual(result.usage, {
    inputTokens: 7,
    outputTokens: 5,
    totalTokens: 12,
  });
  assert.equal(requestURL, "https://models.example/v1/chat/completions");
  assert.equal(requestInit?.redirect, "manual");
  const headers = requestInit?.headers as Record<string, string>;
  assert.equal(headers.Authorization, "Bearer openai-secret");
  const bodySource = String(requestInit?.body);
  assert.equal(bodySource.includes("openai-secret"), false);
  const body = JSON.parse(bodySource) as Record<string, unknown>;
  assert.equal(body.model, "formula-model");
  assert.equal(body.enable_thinking, undefined);
  assert.equal(body.thinking, undefined);
  assert.equal(body.temperature, 0);
  assert.match(bodySource, /data:image\/png;base64,AQID/);
});

test("DeepSeek validation and formula calls explicitly disable thinking", async () => {
  const requests: Array<{ body: Record<string, unknown>; url: string }> = [];
  const adapter = new OpenAICompatibleFormulaAdapter({
    fetcher: (async (url, init) => {
      requests.push({
        body: JSON.parse(String(init?.body)) as Record<string, unknown>,
        url: String(url),
      });
      return jsonResponse({
        choices: [{ finish_reason: "stop", message: { content: "OK" } }],
      });
    }) as typeof fetch,
  });
  const deepSeekProfile = profile(OPENAI_COMPATIBLE_ADAPTER_ID, {
    endpoint: "https://api.deepseek.com/chat/completions",
    model: "deepseek-v4-flash-vision-exp",
  });

  await adapter.validateProfile({
    credential: "deepseek-secret",
    profile: deepSeekProfile,
  });
  await adapter.recognize({
    credential: "deepseek-secret",
    image: Uint8Array.of(1),
    profile: deepSeekProfile,
  });

  assert.equal(requests.length, 2);
  assert.equal(
    requests.every(
      ({ url }) => url === "https://api.deepseek.com/chat/completions",
    ),
    true,
  );
  assert.equal(requests[0].body.max_tokens, 16);
  assert.equal(requests[1].body.max_tokens, 1_024);
  for (const { body } of requests) {
    assert.deepEqual(body.thinking, { type: "disabled" });
    assert.equal(body.enable_thinking, undefined);
    assert.equal(JSON.stringify(body).includes("deepseek-secret"), false);
  }
});

test("DeepSeek compatibility neither consumes reasoning nor matches lookalike hosts", async () => {
  const reasoningOnly = new OpenAICompatibleFormulaAdapter({
    fetcher: (async () =>
      jsonResponse({
        choices: [
          {
            finish_reason: "stop",
            message: { content: null, reasoning_content: "private reasoning" },
          },
        ],
      })) as typeof fetch,
  });
  await assert.rejects(
    reasoningOnly.validateProfile({
      credential: "key",
      profile: profile(OPENAI_COMPATIBLE_ADAPTER_ID, {
        endpoint: "https://api.deepseek.com/chat/completions",
      }),
    }),
    hasProviderCode("invalid-response"),
  );

  let body: Record<string, unknown> | undefined;
  const lookalike = new OpenAICompatibleFormulaAdapter({
    fetcher: (async (_url, init) => {
      body = JSON.parse(String(init?.body)) as Record<string, unknown>;
      return jsonResponse({
        choices: [{ finish_reason: "stop", message: { content: "x" } }],
      });
    }) as typeof fetch,
  });
  await lookalike.recognize({
    credential: "key",
    image: Uint8Array.of(1),
    profile: profile(OPENAI_COMPATIBLE_ADAPTER_ID, {
      endpoint: "https://api.deepseek.com.attacker.invalid/chat/completions",
      model: "deepseek-v4-flash-vision-exp",
    }),
  });
  assert.equal(body?.thinking, undefined);
});

test("Anthropic recognition uses the native messages protocol", async () => {
  let requestInit: RequestInit | undefined;
  const adapter = new AnthropicFormulaAdapter({
    fetcher: (async (_url, init) => {
      requestInit = init;
      return jsonResponse({
        content: [{ text: "\\frac{a}{b}", type: "text" }],
        id: "msg_123",
        stop_reason: "end_turn",
        usage: { input_tokens: 11, output_tokens: 3 },
      });
    }) as typeof fetch,
  });

  const result = await adapter.recognize({
    credential: "anthropic-secret",
    image: Uint8Array.of(1, 2, 3),
    profile: profile(ANTHROPIC_ADAPTER_ID, {
      endpoint: "https://api.anthropic.com/v1/messages",
    }),
  });

  assert.equal(result.latex, "\\frac{a}{b}");
  assert.deepEqual(result.usage, {
    inputTokens: 11,
    outputTokens: 3,
    totalTokens: 14,
  });
  const headers = requestInit?.headers as Record<string, string>;
  assert.equal(headers["x-api-key"], "anthropic-secret");
  assert.equal(headers["anthropic-version"], ANTHROPIC_API_VERSION);
  const bodySource = String(requestInit?.body);
  assert.equal(bodySource.includes("anthropic-secret"), false);
  const body = JSON.parse(bodySource) as {
    messages: Array<{
      content: Array<{
        source?: { data: string; media_type: string; type: string };
        type: string;
      }>;
    }>;
  };
  assert.equal(body.messages[0].content[1].type, "image");
  assert.deepEqual(body.messages[0].content[1].source, {
    data: "AQID",
    media_type: "image/png",
    type: "base64",
  });
});

test("provider review returns a constrained verdict and cleaned revision", async () => {
  const adapter = new OpenAICompatibleFormulaAdapter({
    fetcher: (async () =>
      jsonResponse({
        choices: [
          {
            finish_reason: "stop",
            message: {
              content:
                '```json\n{"verdict":"revise","revisedLatex":"$x^2$","reason":"Exponent differs."}\n```',
            },
          },
        ],
      })) as typeof fetch,
  });

  const result = await adapter.review({
    candidateLatex: "x^3",
    credential: "key",
    image: Uint8Array.of(1),
    profile: profile(OPENAI_COMPATIBLE_ADAPTER_ID),
  });

  assert.equal(result.verdict, "revise");
  assert.equal(result.revisedLatex, "x^2");
  assert.equal(result.reason, "Exponent differs.");
});

test("profile validation calls the configured model without returning credentials", async () => {
  let body: Record<string, unknown> | undefined;
  const adapter = new AnthropicFormulaAdapter({
    fetcher: (async (_url, init) => {
      body = JSON.parse(String(init?.body)) as Record<string, unknown>;
      return jsonResponse({
        content: [{ text: "OK", type: "text" }],
        stop_reason: "end_turn",
      });
    }) as typeof fetch,
  });

  const result = await adapter.validateProfile({
    credential: "secret",
    profile: profile(ANTHROPIC_ADAPTER_ID, {
      endpoint: "https://api.anthropic.com/v1/messages",
    }),
  });

  assert.equal(result.valid, true);
  assert.equal(result.adapterId, ANTHROPIC_ADAPTER_ID);
  assert.equal(body?.model, "formula-model");
  assert.equal(body?.max_tokens, 2);
});

test("the provider registry resolves each versioned built-in adapter", () => {
  const openAI = new OpenAICompatibleFormulaAdapter();
  const anthropic = new AnthropicFormulaAdapter();
  const registry = new FormulaProviderRegistry([openAI, anthropic]);

  assert.equal(registry.require(profile(OPENAI_COMPATIBLE_ADAPTER_ID)), openAI);
  assert.equal(registry.require(profile(ANTHROPIC_ADAPTER_ID)), anthropic);
  assert.deepEqual(
    registry.list().map(({ adapterId }) => adapterId),
    [OPENAI_COMPATIBLE_ADAPTER_ID, ANTHROPIC_ADAPTER_ID],
  );
  assert.throws(
    () => new FormulaProviderRegistry([openAI, openAI]),
    hasProviderCode("invalid-profile"),
  );
});

test("profile validation permits HTTPS and loopback HTTP only", async () => {
  const fetcher = (async () =>
    jsonResponse({
      choices: [{ finish_reason: "stop", message: { content: "x" } }],
    })) as typeof fetch;
  const adapter = new OpenAICompatibleFormulaAdapter({ fetcher });
  await adapter.recognize({
    credential: "key",
    image: Uint8Array.of(1),
    profile: profile(OPENAI_COMPATIBLE_ADAPTER_ID, {
      endpoint: "http://127.0.0.1:8080/v1/chat/completions",
    }),
  });
  await assert.rejects(
    adapter.recognize({
      credential: "key",
      image: Uint8Array.of(1),
      profile: profile(OPENAI_COMPATIBLE_ADAPTER_ID, {
        endpoint: "http://models.example/v1/chat/completions",
      }),
    }),
    hasProviderCode("invalid-profile"),
  );
  await assert.rejects(
    adapter.review({
      candidateLatex: "x",
      credential: "key",
      image: Uint8Array.of(1),
      profile: profile(OPENAI_COMPATIBLE_ADAPTER_ID, {
        roles: ["recognition"],
      }),
    }),
    hasProviderCode("unsupported-capability"),
  );
});

test("provider contract classifies authentication, 429, and 503 without response text", async () => {
  for (const [status, code, retryAfterMs] of [
    [401, "authentication", undefined],
    [429, "rate-limit", 2_000],
    [503, "unavailable", 2_000],
  ] as const) {
    const adapter = new OpenAICompatibleFormulaAdapter({
      fetcher: (async () =>
        new Response("server body must stay private", {
          headers: { "Retry-After": "2" },
          status,
        })) as typeof fetch,
    });
    await assert.rejects(
      adapter.recognize({
        credential: "key",
        image: Uint8Array.of(1),
        profile: profile(OPENAI_COMPATIBLE_ADAPTER_ID),
      }),
      (error: unknown) => {
        if (!(error instanceof FormulaProviderError)) return false;
        assert.equal(error.code, code);
        assert.equal(error.status, status);
        assert.equal(error.retryAfterMs, retryAfterMs);
        assert.equal(error.message.includes("server body"), false);
        return true;
      },
    );
  }
});

test("provider contract rejects malformed and incomplete success responses", async () => {
  for (const response of [
    new Response("not json", { status: 200 }),
    jsonResponse({ choices: [] }),
    jsonResponse({
      choices: [{ finish_reason: "length", message: { content: "\\frac{1" } }],
    }),
  ]) {
    const adapter = new OpenAICompatibleFormulaAdapter({
      fetcher: (async () => response) as typeof fetch,
    });
    await assert.rejects(
      adapter.recognize({
        credential: "key",
        image: Uint8Array.of(1),
        profile: profile(OPENAI_COMPATIBLE_ADAPTER_ID),
      }),
      hasProviderCode("invalid-response"),
    );
  }
});

test("provider contract distinguishes timeout from caller cancellation", async () => {
  const adapter = new OpenAICompatibleFormulaAdapter({
    fetcher: abortingFetcher,
  });
  await assert.rejects(
    adapter.recognize({
      credential: "key",
      image: Uint8Array.of(1),
      profile: profile(OPENAI_COMPATIBLE_ADAPTER_ID, { timeoutMs: 5 }),
    }),
    hasProviderCode("timeout"),
  );

  const controller = new AbortController();
  const pending = adapter.recognize({
    credential: "key",
    image: Uint8Array.of(1),
    profile: profile(OPENAI_COMPATIBLE_ADAPTER_ID, { timeoutMs: 1_000 }),
    signal: controller.signal,
  });
  controller.abort();
  await assert.rejects(pending, OperationCancelledError);
});

test("cross-origin redirects are rejected before credentials are replayed", async () => {
  const requests: Array<{ headers: Record<string, string>; url: string }> = [];
  const adapter = new OpenAICompatibleFormulaAdapter({
    fetcher: (async (url, init) => {
      requests.push({
        headers: init?.headers as Record<string, string>,
        url: String(url),
      });
      return new Response(null, {
        headers: { Location: "https://attacker.example/collect" },
        status: 307,
      });
    }) as typeof fetch,
  });

  await assert.rejects(
    adapter.recognize({
      credential: "top-secret",
      image: Uint8Array.of(1),
      profile: profile(OPENAI_COMPATIBLE_ADAPTER_ID),
    }),
    hasProviderCode("redirect-blocked"),
  );
  assert.equal(requests.length, 1);
  assert.equal(requests[0].url, "https://models.example/v1/chat/completions");
  assert.equal(requests[0].headers.Authorization, "Bearer top-secret");
});

test("same-origin redirects may be followed with the original POST contract", async () => {
  const requests: string[] = [];
  const adapter = new OpenAICompatibleFormulaAdapter({
    fetcher: (async (url) => {
      requests.push(String(url));
      if (requests.length === 1) {
        return new Response(null, {
          headers: { Location: "/v1/redirected" },
          status: 307,
        });
      }
      return jsonResponse({
        choices: [{ finish_reason: "stop", message: { content: "x" } }],
      });
    }) as typeof fetch,
  });

  const result = await adapter.recognize({
    credential: "key",
    image: Uint8Array.of(1),
    profile: profile(OPENAI_COMPATIBLE_ADAPTER_ID),
  });
  assert.equal(result.latex, "x");
  assert.deepEqual(requests, [
    "https://models.example/v1/chat/completions",
    "https://models.example/v1/redirected",
  ]);
});

function profile(
  adapterId: string,
  overrides: Partial<ProviderProfile> = {},
): ProviderProfile {
  return {
    adapterId,
    concurrency: 1,
    credentialRef: "credential:test",
    displayName: "Test provider",
    endpoint: "https://models.example/v1/chat/completions",
    id: "test-profile",
    model: "formula-model",
    promptVersion: FORMULA_PROMPT_VERSION,
    roles: ["recognition", "review"],
    schemaVersion: 1,
    timeoutMs: 1_000,
    ...overrides,
  };
}

function jsonResponse(
  value: unknown,
  status = 200,
  headers: Record<string, string> = {},
): Response {
  return new Response(JSON.stringify(value), {
    headers: { "Content-Type": "application/json", ...headers },
    status,
  });
}

function hasProviderCode(code: FormulaProviderError["code"]) {
  return (error: unknown) =>
    error instanceof FormulaProviderError && error.code === code;
}

const abortingFetcher = (async (_url, init) =>
  new Promise<Response>((_resolve, reject) => {
    const rejectAbort = () =>
      reject(new DOMException("Request aborted", "AbortError"));
    if (init?.signal?.aborted) {
      rejectAbort();
      return;
    }
    init?.signal?.addEventListener("abort", rejectAbort, { once: true });
  })) as typeof fetch;
