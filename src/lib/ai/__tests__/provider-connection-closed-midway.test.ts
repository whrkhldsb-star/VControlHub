// @vitest-environment node
import { createServer, type Server } from "node:http";
import { once } from "node:events";
import { afterEach, describe, expect, it, vi } from "vitest";

vi.mock("@/lib/db", () => ({ prisma: {} }));

import { consumeProviderChatStream } from "../chat-stream";
import { streamReadErrorText } from "../chat-failure-text";

const encoder = new TextEncoder();
const partial = 'data: {"choices":[{"delta":{"content":"收到，这是替"}}]}\n\n';
const servers: Server[] = [];
afterEach(async () => {
  for (const server of servers.splice(0)) {
    server.closeAllConnections();
    await new Promise<void>((resolve) => server.close(() => resolve()));
  }
});

/** A body that delivers `chunks` and then fails the way Node's transport fails under a reader. */
function failingBody(chunks: string[], error: unknown) {
  return new ReadableStream<Uint8Array>({
    start(controller) {
      for (const chunk of chunks) controller.enqueue(encoder.encode(chunk));
      setTimeout(() => controller.error(error), 5);
    },
  });
}
const coded = (message: string, code: string) => Object.assign(new Error(message), { code });

describe("a provider connection that closes while its answer is read", () => {
  it("keeps what arrived and says, in either language, that the provider closed it midway", async () => {
    // The provider writes six characters and drops the socket: Node's fetch reports "terminated".
    const server = createServer((_request, response) => {
      response.writeHead(200, { "Content-Type": "text/event-stream" });
      response.write(partial, () => setTimeout(() => response.socket?.destroy(), 20));
    });
    servers.push(server);
    server.listen(0, "127.0.0.1");
    await once(server, "listening");
    const response = await fetch(`http://127.0.0.1:${(server.address() as { port: number }).port}`);
    const result = await consumeProviderChatStream({ body: response.body!, providerType: "OPENAI", onEvent: vi.fn(), idleTimeoutMs: 5_000 });

    expect(result.content).toBe("收到，这是替");
    expect(result.readError).toMatchObject({ kind: "closed" });
    expect(streamReadErrorText(result.readError, true, "zh")).toBe("AI 服务商在回答途中断开了连接。上面是已经收到的部分，可以点“重试”重新获取完整回答。");
    expect(streamReadErrorText(result.readError, true, "en")).toBe("The AI provider closed the connection midway through its answer. What arrived is above; choose Retry to get the whole answer.");
  });

  it.each([
    ["terminated", Object.assign(new TypeError("terminated"), { cause: coded("other side closed", "UND_ERR_SOCKET") })],
    ["fetch failed", Object.assign(new TypeError("fetch failed"), { cause: coded("read ECONNRESET", "ECONNRESET") })],
    ["ECONNRESET", coded("read ECONNRESET", "ECONNRESET")],
    ["other side closed", coded("other side closed", "UND_ERR_SOCKET")],
    ["socket hang up", coded("socket hang up", "ECONNRESET")],
  ])("reads Node's %s as the provider closing the connection", async (_name, failure) => {
    const result = await consumeProviderChatStream({ body: failingBody([partial], failure), providerType: "OPENAI", onEvent: vi.fn() });
    expect(result.content).toBe("收到，这是替");
    expect(result.readError).toMatchObject({ kind: "closed" });
    expect((result.readError as Error).cause).toBe(failure);
    expect(streamReadErrorText(result.readError, true, "zh")).toMatch(/^AI 服务商在回答途中断开了连接/);
  });

  it("says nothing arrived when the connection closed before the answer, and reads a body that just ends early the same way", async () => {
    const before = await consumeProviderChatStream({ body: failingBody([], new TypeError("terminated")), providerType: "OPENAI", onEvent: vi.fn() });
    expect(streamReadErrorText(before.readError, false, "zh")).toBe("AI 服务商在回答之前断开了连接，没有收到任何内容。可以点“重试”再试一次。");
    const ended = await consumeProviderChatStream({
      body: new ReadableStream({ start(controller) { controller.enqueue(encoder.encode(partial)); controller.close(); } }), providerType: "OPENAI", onEvent: vi.fn(),
    });
    expect(ended.readError).toMatchObject({ kind: "closed" });
  });

  it("leaves an abort and other failures as they are", async () => {
    const abort = new DOMException("The operation was aborted", "AbortError");
    const aborted = await consumeProviderChatStream({ body: failingBody([partial], abort), providerType: "OPENAI", onEvent: vi.fn() });
    expect(aborted.readError).toBe(abort);
    const refused = await consumeProviderChatStream({ body: failingBody(['data: {"error":{"message":"overloaded"}}\n\n'], abort), providerType: "OPENAI", onEvent: vi.fn() });
    expect(refused.readError).toMatchObject({ kind: "failed" });
    expect(streamReadErrorText(refused.readError, false, "en")).toBe("The AI provider reported an error during its answer. The provider said: overloaded");
    expect(streamReadErrorText(refused.readError, false, "zh")).toMatch(/^AI 服务商在回答途中报错。.*overloaded$/);
  });
});
