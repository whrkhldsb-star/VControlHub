// @vitest-environment node
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { serveChatGeneration } from "../chat-lease";

const renew = vi.hoisted(() => vi.fn());
vi.mock("@/lib/db", () => ({ prisma: { $executeRaw: renew } }));

describe("a chat lease spans the request and the streamed response", () => {
  beforeEach(() => {
    vi.useFakeTimers();
    renew.mockReset().mockResolvedValue(1);
  });
  afterEach(() => { vi.useRealTimers(); });

  it("renews while waiting for headers and after returning the response, then stops", async () => {
    const provider = Promise.withResolvers<Response>();
    const finished = vi.fn();
    const response = serveChatGeneration("question", "claim", undefined, ({ onStreamEnd }) => {
      finished.mockImplementation(onStreamEnd!);
      return provider.promise;
    });
    await vi.advanceTimersByTimeAsync(30_000);
    expect(renew).toHaveBeenCalledTimes(1);
    provider.resolve(new Response());
    await response;
    await vi.advanceTimersByTimeAsync(90_000);
    expect(renew).toHaveBeenCalledTimes(4);
    finished();
    await vi.advanceTimersByTimeAsync(60_000);
    expect(renew).toHaveBeenCalledTimes(4);
  });

  it("aborts a stream as soon as its owner loses the lease", async () => {
    renew.mockResolvedValueOnce(0);
    const aborted = vi.fn();
    await serveChatGeneration("question", "claim", undefined, async ({ signal, onStreamEnd }) => {
      signal!.addEventListener("abort", () => { aborted(); onStreamEnd!(); }, { once: true });
      return new Response();
    });
    await vi.advanceTimersByTimeAsync(30_000);
    expect(aborted).toHaveBeenCalledOnce();
    await vi.advanceTimersByTimeAsync(60_000);
    expect(renew).toHaveBeenCalledOnce();
  });

  it("drops the heartbeat on a provider error before streaming", async () => {
    const result = serveChatGeneration("question", "claim", undefined, async () => { throw new Error("offline"); });
    await expect(result).rejects.toThrow("offline");
    await vi.advanceTimersByTimeAsync(60_000);
    expect(renew).not.toHaveBeenCalled();
  });
});
