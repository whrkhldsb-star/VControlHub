// @vitest-environment node
import { createServer } from "node:http";
import type { AddressInfo } from "node:net";
import { describe, expect, it, vi, beforeEach, afterEach } from "vitest";

const { lookupMock } = vi.hoisted(() => ({ lookupMock: vi.fn() }));
vi.mock("node:dns/promises", () => ({
  lookup: lookupMock,
  default: { lookup: lookupMock },
}));
// These tests drive a mocked global fetch; the pinned dispatcher underneath
// the real helper is covered by pinned-fetch.test.ts.
vi.mock("@/lib/security/pinned-fetch", async (importOriginal) => ({
  ...(await importOriginal<typeof import("@/lib/security/pinned-fetch")>()),
  fetchWithPinnedDns: (url: string | URL, init?: RequestInit) => globalThis.fetch(url, init),
}));

import {
  fetchProviderModels,
  postProviderChat,
  aiHttpErrorMessage,
  trimProviderBaseUrl,
  resolveDefaultProviderBaseUrl,
} from "./provider-http";

describe("ai provider-http adapter", () => {
  const originalFetch = globalThis.fetch;

  beforeEach(() => {
    vi.restoreAllMocks();
    lookupMock.mockResolvedValue([{ address: "203.0.113.10", family: 4 }]);
  });

  afterEach(() => {
    globalThis.fetch = originalFetch;
    vi.unstubAllEnvs();
  });

  describe("trimProviderBaseUrl", () => {
    it("returns the trimmed value and strips trailing slashes", () => {
      expect(trimProviderBaseUrl(" https://api.openai.com/v1/ ", "https://default.example/v1")).toBe(
        "https://api.openai.com/v1",
      );
    });

    it("strips multiple trailing slashes", () => {
      expect(trimProviderBaseUrl("https://api.example.com/v1///", "fallback")).toBe(
        "https://api.example.com/v1",
      );
    });

    it("falls back when input is undefined or whitespace", () => {
      expect(trimProviderBaseUrl(undefined, "https://default.example/v1")).toBe(
        "https://default.example/v1",
      );
      expect(trimProviderBaseUrl("   ", "https://default.example/v1///")).toBe(
        "https://default.example/v1",
      );
    });
  });

  describe("aiHttpErrorMessage", () => {
  it("distinguishes model-list authentication, rate-limit, and upstream failures", () => {
    expect(aiHttpErrorMessage(401, "Unauthorized", "models")).toBe(
      "Failed to fetch model list: the provider rejected the API Key",
    );
    expect(aiHttpErrorMessage(429, "rate limit", "models")).toBe(
      "Failed to fetch model list: provider rate limit reached; retry later",
    );
    expect(aiHttpErrorMessage(503, "internal", "models")).toBe(
      "Failed to fetch model list: provider is temporarily unavailable (503)",
    );
    });

    it("formats chat kind with status code and a stable category", () => {
      expect(aiHttpErrorMessage(429, "rate limit", "chat")).toBe("AI request failed (429): rate limited");
    });

    it("falls back to Unknown error when chat body is empty", () => {
      expect(aiHttpErrorMessage(500, "", "chat")).toBe("AI request failed (500): provider unavailable");
    });

    it("keeps upstream error bodies out of diagnostics", () => {
      const long = "x".repeat(800);
      const message = aiHttpErrorMessage(500, long, "chat");
      expect(message).toBe("AI request failed (500): provider unavailable");
      expect(message).not.toContain(long.slice(0, 8));
    });
  });

  describe("fetchProviderModels", () => {
    it("requires HTTPS for public discovery and chat before sending any credentials", async () => {
      const fetch = vi.fn();
      vi.stubGlobal("fetch", fetch);
      lookupMock.mockResolvedValue([{ address: "93.184.216.34", family: 4 }]);
      await expect(fetchProviderModels({ apiKey: "test", baseUrl: "http://public.example/v1" })).rejects.toThrow(/HTTPS/);
      await expect(postProviderChat({ url: "http://public.example/v1/chat/completions", body: {}, headers: { Authorization: "Bearer test" } })).rejects.toThrow(/HTTPS/);
      expect(fetch).not.toHaveBeenCalled();
    });

    it("rejects query-bearing roots on both save and probe", async () => {
      const { normalizeProviderBaseUrl } = await import("./service-crud");
      const url = "https://models.example/v1?region=one";
      expect(() => normalizeProviderBaseUrl(url)).toThrow();
      await expect(fetchProviderModels({ apiKey: "test", baseUrl: url })).rejects.toThrow();
    });

    it("uses the same keyless policy and omits Authorization on probe and chat", async () => {
      const { sendChatRequestToProvider } = await import("./service-runtime");
      const provider = { type: "OPENAI_COMPATIBLE" as const, baseUrl: "https://ollama.lan:11434/v1", apiKey: "" };
      vi.stubEnv("AI_PROVIDER_PRIVATE_HOSTS", "ollama.lan");
      const fetch = vi.fn().mockResolvedValueOnce(Response.json({ data: [{ id: "local-model" }] })).mockResolvedValueOnce(new Response("{}"));
      vi.stubGlobal("fetch", fetch);
      try {
        expect(await fetchProviderModels(provider)).toEqual([{ id: "local-model" }]);
        await sendChatRequestToProvider({ providerId: "local", model: "local-model", messages: [] }, provider);
        expect(fetch).toHaveBeenCalledTimes(2);
        for (const [, options] of fetch.mock.calls) expect(new Headers(options.headers).has("authorization")).toBe(false);
        await expect(fetchProviderModels({ ...provider, baseUrl: "http://unlisted.lan:11434/v1" })).rejects.toThrow();
        expect(fetch).toHaveBeenCalledTimes(2);
      } finally {
        vi.unstubAllEnvs();
      }
    });

    it("GETs /models with Bearer auth and returns id-validated rows from data.data", async () => {
      const fetchMock = vi.fn(async () =>
        new Response(
          JSON.stringify({
            data: [
              { id: "gpt-4o", name: "GPT-4o", owned_by: "openai" },
              { id: "gpt-4.1" },
            ],
          }),
          { status: 200 },
        ),
      );
      globalThis.fetch = fetchMock as unknown as typeof fetch;

      const models = await fetchProviderModels({
        apiKey: " sk-test ",
        baseUrl: "https://api.openai.com/v1/",
      });

      expect(fetchMock).toHaveBeenCalledTimes(1);
      const [url, init] = fetchMock.mock.calls[0] as unknown as [string, RequestInit];
      expect(url).toBe("https://api.openai.com/v1/models");
      expect(init.method).toBe("GET");
    expect(init.redirect).toBe("error");
      expect((init.headers as Record<string, string>).Authorization).toBe("Bearer sk-test");
      expect(init.signal).toBeInstanceOf(AbortSignal);
      expect(models).toEqual([
        { id: "gpt-4o", name: "GPT-4o", owned_by: "openai" },
        { id: "gpt-4.1" },
      ]);
    });

    it.each([
      ["ANTHROPIC", "https://api.anthropic.com/v1/models?limit=1000"],
      ["GOOGLE", "https://generativelanguage.googleapis.com/v1beta/openai/models"],
    ])("probes the %s native default and rejects legacy OpenAI destinations", async (type, url) => {
      const fetch = vi.fn(async () => Response.json({ data: [{ id: "native-model" }] }));
      globalThis.fetch = fetch;
      await fetchProviderModels({ type, baseUrl: resolveDefaultProviderBaseUrl(type), apiKey: "native-key" });
      expect(fetch).toHaveBeenCalledWith(url, expect.anything());
      await fetchProviderModels({ type, baseUrl: resolveDefaultProviderBaseUrl(type) + ":443/", apiKey: "native-key" });
      expect(fetch).toHaveBeenLastCalledWith(url, expect.anything());
      await expect(fetchProviderModels({ type, baseUrl: "https://api.openai.com/v1", apiKey: "native-key" })).rejects.toThrow();
      expect(fetch).toHaveBeenCalledTimes(2);
    });

    it("reads Anthropic cursors on the same deadline, filtering invalid IDs and metadata", async () => {
      const first = { data: [{ id: " one ", owned_by: { invalid: true }, context_length: "1024" }, { id: "x".repeat(257) }],
        has_more: true, last_id: "page-1" };
      const fetch = vi.fn().mockResolvedValueOnce(Response.json(first))
        .mockResolvedValueOnce(Response.json({ data: [{ id: "one" }, { id: "two", context_length: 4096, name: "second" }] }));
      vi.stubGlobal("fetch", fetch);
      const input = { type: "ANTHROPIC", apiKey: "test", baseUrl: "https://models.example/v1" };
      expect(await fetchProviderModels(input)).toEqual([{ id: "one" }, { id: "two", name: "second", context_length: 4096 }]);
      expect(new URL(fetch.mock.calls[1]![0]).searchParams.get("after_id")).toBe("page-1");
      expect(fetch.mock.calls[1]![1].signal).toBe(fetch.mock.calls[0]![1].signal);
      fetch.mockImplementation(async () => Response.json(first));
      await expect(fetchProviderModels(input)).rejects.toThrow(/pagination/i);
      expect(fetch).toHaveBeenCalledTimes(4);
    });

    it.each(["https://public.example/v1", "http://private.example/v1"])("cancels an outstanding DNS lookup for %s", async (url) => {
      vi.stubEnv("AI_PROVIDER_PRIVATE_HOSTS", "private.example");
      const lookup = Promise.withResolvers<Array<{ address: string; family: number }>>();
      lookupMock.mockReturnValueOnce(lookup.promise);
      const fetch = vi.fn();
      vi.stubGlobal("fetch", fetch);
      const controller = new AbortController();
      const result = postProviderChat({ url, body: {}, signal: controller.signal });
      try {
        await vi.waitFor(() => expect(lookupMock).toHaveBeenCalledWith(new URL(url).hostname, expect.anything()));
        const reason = new Error("cancelled by caller");
        controller.abort(reason);
        await expect(result).rejects.toBe(reason);
        expect(fetch).not.toHaveBeenCalled();
      } finally {
        lookup.resolve([]);
      }
    });

    it("authenticates an Anthropic model list with x-api-key and asks for every page entry", async () => {
      // Anthropic takes Bearer only for OAuth tokens: an API key sent that way
      // was refused, so an Anthropic provider could never list its models.
      const fetchMock = vi.fn(async () =>
        new Response(JSON.stringify({ data: [{ type: "model", id: "claude-opus-5-5", display_name: "Claude Opus 5.5" }], has_more: false }), { status: 200 }),
      );
      globalThis.fetch = fetchMock as unknown as typeof fetch;

      const models = await fetchProviderModels({ apiKey: " sk-ant ", baseUrl: "https://api.anthropic.com/v1", type: "ANTHROPIC" });

      const [url, init] = fetchMock.mock.calls[0] as unknown as [string, RequestInit];
      expect(url).toBe("https://api.anthropic.com/v1/models?limit=1000");
      const headers = init.headers as Record<string, string>;
      expect(headers["x-api-key"]).toBe("sk-ant");
      expect(headers["anthropic-version"]).toBe("2023-06-01");
      expect(headers.Authorization).toBeUndefined();
      expect(models.map((m) => m.id)).toEqual(["claude-opus-5-5"]);
    });

    it("falls back to data.models when data.data is absent", async () => {
      const fetchMock = vi.fn(async () =>
        new Response(JSON.stringify({ models: [{ id: "claude-3.5" }] }), { status: 200 }),
      );
      globalThis.fetch = fetchMock as unknown as typeof fetch;

      const models = await fetchProviderModels({
        apiKey: "sk-x",
        baseUrl: "https://api.example.com/v1",
      });

      expect(models).toEqual([{ id: "claude-3.5" }]);
    });

    it("filters out rows with missing or empty id", async () => {
      const fetchMock = vi.fn(async () =>
        new Response(
          JSON.stringify({
            data: [
              { id: "valid" },
              { id: "" },
              { name: "no id" },
              { id: "   " },
              { id: 123 },
            ],
          }),
          { status: 200 },
        ),
      );
      globalThis.fetch = fetchMock as unknown as typeof fetch;

      const models = await fetchProviderModels({
        apiKey: "sk-x",
        baseUrl: "https://api.example.com/v1",
      });

      expect(models.map((m) => m.id)).toEqual(["valid"]);
    });

    it("rejects successful responses that contain no usable model rows", async () => {
      globalThis.fetch = vi.fn(async () =>
        new Response(JSON.stringify({ url: "https://unrelated.example/anything" }), { status: 200 }),
      ) as unknown as typeof fetch;

      await expect(
        fetchProviderModels({ apiKey: "sk-x", baseUrl: "https://api.example.com/v1" }),
      ).rejects.toThrow("AI provider returned no usable models");
    });

    it("throws a generic model-list-fetch-failed message on non-2xx", async () => {
      const fetchMock = vi.fn(
        async () => new Response("upstream blew up", { status: 401, statusText: "Unauthorized" }),
      );
      globalThis.fetch = fetchMock as unknown as typeof fetch;

    await expect(
      fetchProviderModels({ apiKey: "sk-x", baseUrl: "https://api.example.com/v1" }),
    ).rejects.toThrow("Failed to fetch model list: the provider rejected the API Key");
  });

  it("turns provider timeouts into an actionable model-list error", async () => {
    globalThis.fetch = vi.fn(async () => {
      throw new DOMException("timed out", "TimeoutError");
    }) as unknown as typeof fetch;

    await expect(
      fetchProviderModels({ apiKey: "sk-x", baseUrl: "https://api.example.com/v1" }),
    ).rejects.toMatchObject({ status: 504, message: expect.stringContaining("30") });
  });

  it.each([
    ["ECONNREFUSED", /拒绝了连接|refused/], ["ENOTFOUND", /域名|domain name/], ["UND_ERR_CONNECT_TIMEOUT", /连接超时|timed out/],
    ["DEPTH_ZERO_SELF_SIGNED_CERT", /证书|certificate/], ["ECONNRESET", /中断|closed/], ["EWHATEVER", /核对地址|address/],
  ])("says why nothing answered, from the code fetch keeps in the cause: %s", async (code, words) => {
    globalThis.fetch = vi.fn(async () => {
      throw Object.assign(new TypeError("fetch failed"), { cause: new AggregateError([Object.assign(new Error("connect"), { code })]) });
    }) as unknown as typeof fetch;

    await expect(
      fetchProviderModels({ apiKey: "sk-x", baseUrl: "https://api.example.com/v1" }),
    ).rejects.toMatchObject({ status: 502, code: "EXTERNAL_SERVICE_ERROR", message: expect.stringMatching(words) });
  });

    it("rejects empty API keys with the same business-side validation error", async () => {
      await expect(
        fetchProviderModels({ apiKey: "   ", baseUrl: "https://api.example.com/v1" }),
      ).rejects.toThrow("必须填写 API Key");
    });

    it("pins named and literal local HTTP providers and preserves the virtual host and authentication", async () => {
      const received: Array<{ host?: string; authorization?: string }> = [];
      const server = createServer((request, response) => {
        received.push({ host: request.headers.host, authorization: request.headers.authorization });
        response.end(JSON.stringify({ data: [{ id: "local-model" }] }));
      });
      await new Promise<void>((resolve, reject) => server.once("error", reject).listen(0, "127.0.0.1", resolve));
      try {
        const { port } = server.address() as AddressInfo;
        vi.stubEnv("AI_PROVIDER_PRIVATE_HOSTS", "ollama.lan,127.0.0.1");
        lookupMock.mockResolvedValue([{ address: "127.0.0.1", family: 4 }]);
        const baseUrl = `http://ollama.lan:${port}/v1`;
        const models = await fetchProviderModels({ apiKey: "test-key", baseUrl });
        expect(models).toEqual([{ id: "local-model" }]);
        const chat = await postProviderChat({ url: `${baseUrl}/chat/completions`, body: { stream: true } });
        await expect(chat.json()).resolves.toHaveProperty("data");
        await fetchProviderModels({ apiKey: "literal", baseUrl: `http://127.0.0.1:${port}/v1` });
        await expect(fetchProviderModels({ apiKey: "test-key", baseUrl: `http://unlisted.lan:${port}/v1` })).rejects.toThrow();
        expect(received).toEqual([
          { host: `ollama.lan:${port}`, authorization: "Bearer test-key" },
          { host: `ollama.lan:${port}`, authorization: undefined },
          { host: `127.0.0.1:${port}`, authorization: "Bearer literal" },
        ]);
      } finally {
        server.closeAllConnections();
        await new Promise<void>((resolve) => server.close(() => resolve()));
      }
    });

    it("rejects listed public literals and public or mixed DNS answers for plaintext requests", async () => {
      const { normalizeProviderBaseUrl } = await import("./service-crud");
      vi.stubEnv("AI_PROVIDER_PRIVATE_HOSTS", "listed.test,93.184.216.34");
      expect(() => normalizeProviderBaseUrl("http://93.184.216.34/v1")).toThrow(/HTTPS/);
      for (const addresses of [["93.184.216.34"], ["10.0.0.8", "93.184.216.34"]]) {
        lookupMock.mockResolvedValue(addresses.map((address) => ({ address, family: 4 })));
        await expect(fetchProviderModels({ apiKey: "test", baseUrl: "http://listed.test/v1" })).rejects.toThrow(/HTTPS/);
        await expect(postProviderChat({ url: "http://listed.test/v1/chat/completions", body: {} })).rejects.toThrow(/HTTPS/);
      }
    });

    it("never reaches a metadata address, listed or not", async () => {
      vi.stubEnv("AI_PROVIDER_PRIVATE_HOSTS", "169.254.169.254");
      globalThis.fetch = vi.fn() as unknown as typeof fetch;
      await expect(fetchProviderModels({ apiKey: "sk-x", baseUrl: "http://169.254.169.254/v1" })).rejects.toThrow();
      expect(globalThis.fetch).not.toHaveBeenCalled();
      vi.unstubAllEnvs();
    });

    it("rejects provider hostnames that resolve to metadata or private networks", async () => {
      lookupMock.mockResolvedValue([{ address: "169.254.169.254", family: 4 }]);
      const fetchMock = vi.fn();
      globalThis.fetch = fetchMock as unknown as typeof fetch;

      await expect(
        fetchProviderModels({ apiKey: "sk-x", baseUrl: "https://provider.example/v1" }),
      ).rejects.toThrow(/private|metadata|内网/i);
      expect(fetchMock).not.toHaveBeenCalled();
    });
  });

  describe("postProviderChat", () => {
    it("does not contact a provider for an already cancelled request", async () => {
      const controller = new AbortController();
      controller.abort();
      globalThis.fetch = vi.fn();
      await expect(postProviderChat({ url: "https://api.example.com/chat/completions", body: {}, signal: controller.signal })).rejects.toMatchObject({ name: "AbortError" });
      expect(fetch).not.toHaveBeenCalled();
    });

    it("cancels a pending upstream fetch without misreporting it as a timeout", async () => {
      const controller = new AbortController();
      globalThis.fetch = vi.fn((_url, init) => new Promise<Response>((_resolve, reject) => {
        init?.signal?.addEventListener("abort", () => reject(init.signal?.reason), { once: true });
      }));
      const pending = postProviderChat({ url: "https://api.example.com/chat/completions", body: {}, signal: controller.signal });
      const assertion = expect(pending).rejects.toMatchObject({ name: "AbortError" });
      await vi.waitFor(() => expect(fetch).toHaveBeenCalledTimes(1));
      controller.abort();
      await assertion;
    });
    it("POSTs JSON body with Content-Type + caller headers, returns Response on 2xx", async () => {
      const fetchMock = vi.fn(
        async () => new Response("ok-stream", { status: 200, headers: { "x-trace": "abc" } }),
      );
      globalThis.fetch = fetchMock as unknown as typeof fetch;

      const response = await postProviderChat({
        url: "https://api.openai.com/v1/chat/completions",
        body: { model: "gpt-4o", messages: [{ role: "user", content: "hi" }] },
        headers: { Authorization: "Bearer sk-test" },
      });

      const [url, init] = fetchMock.mock.calls[0] as unknown as [string, RequestInit];
      expect(url).toBe("https://api.openai.com/v1/chat/completions");
      expect(init.method).toBe("POST");
    expect(init.redirect).toBe("error");
      expect((init.headers as Record<string, string>)["Content-Type"]).toBe("application/json");
      expect((init.headers as Record<string, string>).Authorization).toBe("Bearer sk-test");
      expect(init.signal).toBeInstanceOf(AbortSignal);
      expect(init.body).toBe(
        JSON.stringify({ model: "gpt-4o", messages: [{ role: "user", content: "hi" }] }),
      );
      expect(await response.text()).toBe("ok-stream");
    });

  it("returns a categorized chat error on non-2xx", async () => {
      const fetchMock = vi.fn(
        async () => new Response("rate limit reached", { status: 429 }),
      );
      globalThis.fetch = fetchMock as unknown as typeof fetch;

      await expect(
        postProviderChat({
          url: "https://api.openai.com/v1/chat/completions",
          body: { model: "gpt-4o" },
          headers: { Authorization: "Bearer sk-test" },
        }),
      ).rejects.toThrow("AI request failed (429): rate limited");
  });

  it("turns provider timeouts into an actionable chat error", async () => {
    globalThis.fetch = vi.fn(async () => {
      throw new DOMException("timed out", "TimeoutError");
    }) as unknown as typeof fetch;

    await expect(
      postProviderChat({
        url: "https://api.example.com/v1/chat/completions",
        body: { model: "gpt-4o" },
      }),
    ).rejects.toMatchObject({ status: 504, message: expect.stringContaining("Timed out waiting for the provider after 90 seconds") });
  });

  it("bounds only time-to-first-byte for streaming chat requests", async () => {
    globalThis.fetch = vi.fn(async () => {
      throw new DOMException("timed out", "TimeoutError");
    }) as unknown as typeof fetch;

    await expect(
      postProviderChat({
        url: "https://api.example.com/v1/chat/completions",
        body: { model: "gpt-4o", stream: true },
      }),
    ).rejects.toMatchObject({ status: 504, message: expect.stringContaining("Timed out waiting for the provider after 45 seconds") });
  });

  it("disarms the first-byte timer once streaming headers arrive so a slow body is not aborted", async () => {
    vi.useFakeTimers();
    try {
      let capturedSignal: AbortSignal | null | undefined;
      const fetchMock = vi.fn(async (_url: string, init?: RequestInit) => {
        capturedSignal = init?.signal ?? undefined;
        return new Response("stream-body", { status: 200 });
      });
      globalThis.fetch = fetchMock as unknown as typeof fetch;

      await postProviderChat({
        url: "https://api.example.com/v1/chat/completions",
        body: { model: "gpt-4o", stream: true },
      });

      // Past the 45s first-byte window (and even past the old 90s total
      // cap): the signal must stay live so the body can stream on.
      await vi.advanceTimersByTimeAsync(120_000);
      expect(capturedSignal).toBeInstanceOf(AbortSignal);
      expect(capturedSignal!.aborted).toBe(false);
    } finally {
      vi.useRealTimers();
    }
  });

  it("still forwards a late caller abort on the non-streaming path after headers arrive", async () => {
    // AbortSignal.timeout is native and not driven by vitest's fake timers,
    // so the total cap itself is covered by the TimeoutError tests above;
    // here we verify the caller's cancellation keeps propagating once the
    // composite signal has been handed to fetch.
    const controller = new AbortController();
    let capturedSignal: AbortSignal | null | undefined;
    globalThis.fetch = vi.fn(async (_url: string, init?: RequestInit) => {
      capturedSignal = init?.signal ?? undefined;
      return new Response("json-body", { status: 200 });
    }) as unknown as typeof fetch;

    await postProviderChat({
      url: "https://api.example.com/v1/chat/completions",
      body: { model: "gpt-4o" },
      signal: controller.signal,
    });

    expect(capturedSignal!.aborted).toBe(false);
    controller.abort();
    expect(capturedSignal!.aborted).toBe(true);
  });

    it("falls back to Unknown error when error body cannot be read", async () => {
      const fetchMock = vi.fn(async () => ({
        ok: false,
        status: 500,
        headers: new Headers(),
        text: async () => {
          throw new Error("cannot read body");
        },
      }));
      globalThis.fetch = fetchMock as unknown as typeof fetch;

      await expect(
        postProviderChat({
          url: "https://api.openai.com/v1/chat/completions",
          body: { model: "gpt-4o" },
        }),
      ).rejects.toThrow("AI request failed (500): provider unavailable");
    });

    it("still applies Content-Type when caller passes no headers", async () => {
      const fetchMock = vi.fn(async () => new Response("", { status: 200 }));
      globalThis.fetch = fetchMock as unknown as typeof fetch;

      await postProviderChat({
        url: "https://api.example.com/v1/chat/completions",
        body: { hello: "world" },
      });

      const [, init] = fetchMock.mock.calls[0] as unknown as [string, RequestInit];
      expect((init.headers as Record<string, string>)["Content-Type"]).toBe("application/json");
    });
  });
});
