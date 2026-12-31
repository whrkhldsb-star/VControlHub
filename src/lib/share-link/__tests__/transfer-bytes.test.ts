import { beforeEach, expect, it, vi } from "vitest";
import { measureShareResponse } from "../download-response";

const logs = vi.hoisted(() => ({ create: vi.fn(), updateMany: vi.fn() }));
vi.mock("@/lib/db", () => ({ prisma: { shareAccessLog: logs } }));

beforeEach(() => { vi.resetAllMocks(); });

it("counts only chunks read before cancellation and cancels the source once", async () => {
  const cancel = vi.fn();
  const source = new ReadableStream({
    start(controller) {
      controller.enqueue(new Uint8Array(10));
      controller.enqueue(new Uint8Array(50));
    },
    cancel,
  });
  const access = { shareLinkId: "s", ip: "203.0.113.1", receipt: "download" };
  const reader = measureShareResponse(new Response(source), access).body!.getReader();
  await reader.read();
  await reader.cancel();
  expect(cancel).toHaveBeenCalledOnce();
  expect(logs.create).not.toHaveBeenCalled();
  expect(logs.updateMany).toHaveBeenCalledExactlyOnceWith({
    where: { id: "download", action: "download", shareLinkId: "s" },
    data: { bytesSent: BigInt(10) },
  });
});

it("records preview bytes separately without claiming a download", async () => {
  const access = { shareLinkId: "s", ip: "203.0.113.1", userAgent: "Browser" };
  const response = measureShareResponse(new Response("中文"), access);
  expect(await response.text()).toBe("中文");
  expect(logs.create).toHaveBeenCalledExactlyOnceWith({ data: { ...access, action: "stream", bytesSent: BigInt(6) } });
  expect(logs.updateMany).not.toHaveBeenCalled();
});
