import { describe, expect, it, vi } from "vitest";

import { consumeProviderChatStream, ProviderStreamClosedError } from "../chat-stream";

const encoder = new TextEncoder();

function streamChunks(chunks: string[]): ReadableStream<Uint8Array> {
  return new ReadableStream({
    start(controller) {
      chunks.forEach((chunk) => controller.enqueue(encoder.encode(chunk)));
      controller.close();
    },
  });
}

describe("consumeProviderChatStream", () => {
  it("assembles OpenAI content, reasoning, usage, and sparse tool-call deltas", async () => {
    const onEvent = vi.fn();
    const result = await consumeProviderChatStream({
      providerType: "OPENAI",
      body: streamChunks([
        'data: {"choices":[{"delta":{"reasoning_content":"check "}}]}\n',
        'data: {"choices":[{"delta":{"content":"hello"}}]}\n\n',
        'data: {"choices":[{"delta":{"tool_calls":[{"index":2,"id":"call-2","function":{"name":"get_","arguments":"{\\"id\\":"}}]}}]}\n',
        'data: {"choices":[{"delta":{"tool_calls":[{"index":2,"function":{"name":"server","arguments":"\\"srv-1\\"}"}}]}}],"usage":{"prompt_tokens":7,"completion_tokens":3}}\n',
        "data: [DONE]\n\n",
      ]),
      onEvent,
    });

    expect(result).toEqual({
      content: "hello",
      reasoning: "check ",
      inputTokens: 7,
      outputTokens: 3,
      toolCalls: [
        {
          id: "call-2",
          type: "function",
          function: { name: "get_server", arguments: '{"id":"srv-1"}' },
        },
      ],
      readError: undefined,
    });
    expect(onEvent.mock.calls.map(([event]) => event)).toEqual([
      { type: "reasoning", content: "check " },
      { type: "content", content: "hello" },
    ]);
  });

  it("caps the allocated slot when different calls reuse the last provider index", async () => {
    const calls = ["one", "over-limit"].map((id) => ({ index: 1023, id, function: { name: "list_servers", arguments: "{}" } }));
    const result = await consumeProviderChatStream({ providerType: "OPENAI",
      body: streamChunks(["data: " + JSON.stringify({ choices: [{ delta: { tool_calls: calls } }] }) + "\n\n"]), onEvent: vi.fn() });
    expect(result.readError).toEqual(expect.objectContaining({ message: expect.stringContaining("too many tool calls") }));
    expect(result.toolCalls.map((c) => c.id)).not.toContain("over-limit");
  });

  it("keeps every tool call of an OpenAI-compatible provider that numbers or names them differently", async () => {
    const calls = async (lines: string[]) => (await consumeProviderChatStream({
      providerType: "OPENAI_COMPATIBLE",
      body: streamChunks([...lines.map((line) => `data: ${line}\n`), "data: [DONE]\n\n"]),
      onEvent: vi.fn(),
    })).toolCalls.map((call) => `${call.id}:${call.function.name}(${call.function.arguments})`);
    const delta = (toolCalls: unknown[]) => JSON.stringify({ choices: [{ delta: { tool_calls: toolCalls } }] });

    // Gemini's compatible endpoint sends whole calls with no index at all.
    expect(await calls([
      delta([{ id: "a", function: { name: "list_servers", arguments: "{}" } }]),
      delta([{ id: "b", function: { name: "get_server_status", arguments: '{"serverId":"s1"}' } }]),
    ])).toEqual(["a:list_servers({})", 'b:get_server_status({"serverId":"s1"})']);

    // Every call numbered 0: the second replaced the first.
    expect(await calls([
      delta([{ index: 0, id: "a", function: { name: "list_servers", arguments: "{}" } }]),
      delta([{ index: 0, id: "b", function: { name: "list_backups", arguments: "" } }]),
      delta([{ index: 0, function: { arguments: '{"type":"FULL"}' } }]),
    ])).toEqual(["a:list_servers({})", 'b:list_backups({"type":"FULL"})']);

    // Two calls share an index, then a known id resumes. Both indexed and
    // unindexed fragments now belong to the resumed call, not the newer one.
    expect(await calls([
      delta([{ index: 0, id: "a", function: { name: "first", arguments: "" } }, { index: 0, id: "b", function: { name: "second", arguments: "{}" } }]),
      delta([{ index: 0, id: "a", function: { arguments: '{"key":' } }]),
      delta([{ index: 0, function: { arguments: '"value"' } }]),
      delta([{ function: { arguments: "}" } }]),
    ])).toEqual(['a:first({"key":"value"})', "b:second({})"]);

    // The id repeated on every fragment: each fragment replaced what had been collected.
    expect(await calls([
      delta([{ index: 0, id: "a", function: { name: "read_file", arguments: '{"filePath":' } }]),
      delta([{ index: 0, id: "a", function: { name: "read_file", arguments: '"/etc/hosts"}' } }]),
    ])).toEqual(['a:read_file({"filePath":"/etc/hosts"})']);

    // No index and the id only on the first fragment: the later fragments were dropped.
    expect(await calls([
      delta([{ id: "a", function: { name: "read_file", arguments: '{"filePath":' } }]),
      delta([{ function: { arguments: '"/etc/hosts"}' } }]),
    ])).toEqual(['a:read_file({"filePath":"/etc/hosts"})']);

    // The official shape is read as before: parallel calls, each on its own index.
    expect(await calls([
      delta([{ index: 0, id: "a", function: { name: "list_servers", arguments: "" } }, { index: 1, id: "b", function: { name: "list_backups", arguments: "" } }]),
      delta([{ index: 1, function: { arguments: '{"type":"FULL"}' } }]),
      delta([{ index: 0, function: { arguments: "{}" } }]),
    ])).toEqual(["a:list_servers({})", 'b:list_backups({"type":"FULL"})']);
  });

  it("parses official Anthropic text, thinking, tool, and usage events across chunks", async () => {
    const onEvent = vi.fn();
    const result = await consumeProviderChatStream({
      providerType: "ANTHROPIC",
      body: streamChunks([
        'data: {"type":"message_start","message":{"usage":{"input_tokens":11}}}\r\n',
        'data: {"type":"content_block_delta","index":0,"delta":{"type":"thinking_delta","thinking":"plan"}}\n',
        'data: {"type":"content_block_delta","index":1,"delta":{"type":"text_delta","text":"answer"}}\n',
        'data: {"type":"content_block_start","index":2,"content_block":{"type":"tool_use","id":"tool-1","name":"list_servers","input":{}}}\n',
        'data: {"type":"content_block_delta","index":2,"delta":{"type":"input_json_delta","partial_json":"{\\"status\\":\\"up\\"}"}}\n',
        'data: {"type":"message_delta","usage":{"output_tokens":5}}',
      ]),
      onEvent,
    });

    expect(result.content).toBe("answer");
    expect(result.reasoning).toBe("plan");
    expect(result.inputTokens).toBe(11);
    expect(result.outputTokens).toBe(5);
    expect(result.toolCalls).toEqual([
      {
        id: "tool-1",
        type: "function",
        function: { name: "list_servers", arguments: '{"status":"up"}' },
      },
    ]);
    expect(onEvent).toHaveBeenCalledTimes(2);
  });

  it("finishes a native empty input only when its block closes", async () => {
    const start = (index: number) => ({ type: "content_block_start", index, content_block: { type: "tool_use", id: "c" + index, name: "list_servers", input: {} } });
    const finish = (index: number) => ({ type: "content_block_stop", index });
    const parse = (events: object[]) => consumeProviderChatStream({ providerType: "ANTHROPIC", onEvent: vi.fn(),
      body: streamChunks(events.map((event) => "data: " + JSON.stringify(event) + "\n\n")) });
    const complete = await parse([start(0), finish(0), start(1), { type: "content_block_delta", index: 1,
      delta: { type: "input_json_delta", partial_json: "{}" } }, finish(1), { type: "message_stop" }]);
    expect(complete.readError).toBeFalsy();
    expect(complete.toolCalls.map((call) => call.function.arguments)).toEqual(["{}", "{}"]);
    const truncated = await parse([start(0)]);
    expect(truncated.readError).toBeTruthy();
    expect(truncated.toolCalls[0]?.function.arguments).toBe("");
  });

  it("keeps parsed output when the upstream reader fails", async () => {
    const upstreamError = new Error("upstream disconnected");
    let pullCount = 0;
    const body = new ReadableStream<Uint8Array>({
      pull(controller) {
        pullCount += 1;
        if (pullCount === 1) {
          controller.enqueue(
            encoder.encode('data: {"choices":[{"delta":{"content":"partial"}}]}\n'),
          );
        } else {
          controller.error(upstreamError);
        }
      },
    });

    const result = await consumeProviderChatStream({
      providerType: "OPENAI_COMPATIBLE",
      body,
      onEvent: vi.fn(),
    });

    expect(result.content).toBe("partial");
    expect(result.readError).toBeInstanceOf(ProviderStreamClosedError);
    expect((result.readError as Error).cause).toBe(upstreamError);
  });

  it("cancels a provider stream that never finishes", async () => {
    let cancelled = false;
    const body = new ReadableStream<Uint8Array>({
      cancel() {
        cancelled = true;
      },
    });

    const result = await consumeProviderChatStream({
      providerType: "OPENAI",
      body,
      onEvent: vi.fn(),
      timeoutMs: 10,
    });

    expect(cancelled).toBe(true);
    expect(result.readError).toEqual(
      new Error("AI provider stream timed out after 0.01 seconds"),
    );
  });

  it("aborts a stalled stream via the idle watchdog even when the total cap is generous", async () => {
    vi.useFakeTimers();
    try {
      let cancelled = false;
      const body = new ReadableStream<Uint8Array>({
        // First chunk arrives; the second never does.
        start(controller) {
          controller.enqueue(encoder.encode('data: {"choices":[{"delta":{"content":"partial"}}]}\n\n'));
        },
        cancel() {
          cancelled = true;
        },
      });

      const pending = consumeProviderChatStream({
        providerType: "OPENAI",
        body,
        onEvent: vi.fn(),
        idleTimeoutMs: 500,
        totalTimeoutMs: 10 * 60_000,
      });
      await vi.advanceTimersByTimeAsync(600);
      const result = await pending;

      expect(cancelled).toBe(true);
      expect(result.content).toBe("partial");
      expect(result.readError).toEqual(
        new Error("AI provider stream stalled for 0.5 seconds without data"),
      );
    } finally {
      vi.useRealTimers();
    }
  });

  it("resets the idle watchdog on every chunk so a long but steady stream survives", async () => {
    vi.useFakeTimers();
    try {
      const chunks = ["first\n", "second\n", "third\n"];
      const body = new ReadableStream<Uint8Array>({
        async pull(controller) {
          // Each chunk waits just under the idle budget: no single gap trips
          // the watchdog, but the total (3 × 80ms) would exceed one window.
          await new Promise((resolve) => setTimeout(resolve, 80));
          const chunk = chunks.shift();
          if (chunk === undefined) {
            controller.enqueue(encoder.encode("data: [DONE]\n\n"));
            controller.close();
            return;
          }
          controller.enqueue(encoder.encode(`data: {"choices":[{"delta":{"content":"${chunk.trim()}"}}]}\n\n`));
        },
      });

      const pending = consumeProviderChatStream({
        providerType: "OPENAI",
        body,
        onEvent: vi.fn(),
        idleTimeoutMs: 100,
        totalTimeoutMs: 10 * 60_000,
      });
      await vi.advanceTimersByTimeAsync(500);
      const result = await pending;

      expect(result.readError).toBeUndefined();
      expect(result.content).toBe("firstsecondthird");
    } finally {
      vi.useRealTimers();
    }
  });

  it("reports a body that ends without any completion marker as cut off", async () => {
    for (const providerType of ["OPENAI", "ANTHROPIC"] as const) {
      const chunk = providerType === "OPENAI"
        ? 'data: {"choices":[{"delta":{"content":"The first step is to "},"finish_reason":null}]}\n'
        : 'data: {"type":"content_block_delta","index":0,"delta":{"type":"text_delta","text":"The first step is to "}}\n';
      const result = await consumeProviderChatStream({ providerType, body: streamChunks([chunk]), onEvent: vi.fn() });
      expect(result.content).toBe("The first step is to ");
      expect(String(result.readError)).toMatch(/ended before the response was complete/);
    }
    // A finish_reason is completion evidence even without [DONE].
    const finished = await consumeProviderChatStream({
      providerType: "OPENAI",
      body: streamChunks(['data: {"choices":[{"delta":{"content":"done"},"finish_reason":"stop"}]}\n']),
      onEvent: vi.fn(),
    });
    expect(finished.readError).toBeUndefined();
  });

  it("skips malformed chunks without dropping later valid events", async () => {
    const result = await consumeProviderChatStream({
      providerType: "OPENAI",
      body: streamChunks([
        "data: {not-json}\n",
        'data:{"choices":[{"delta":{"content":"ok"}}]}\n',
        "data: [DONE]",
      ]),
      onEvent: vi.fn(),
    });

    expect(result.content).toBe("ok");
    expect(result.readError).toBeUndefined();
  });
});
