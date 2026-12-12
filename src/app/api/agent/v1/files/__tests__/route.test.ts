import { createHash } from "node:crypto";
import { beforeEach, describe, expect, it, vi } from "vitest";

const mocks = vi.hoisted(() => ({
  rate: vi.fn(), lookup: vi.fn(), read: vi.fn(), poll: vi.fn(),
}));

vi.mock("@/lib/http/rate-limit-presets", () => ({ withRateLimit: mocks.rate, FILE_AGENT_POLL_LIMIT: {} }));
vi.mock("@/lib/db", () => ({ prisma: { agentFileShare: { findFirst: mocks.lookup } } }));
vi.mock("@/lib/http/request-body", () => ({ readRequestBodyBuffer: mocks.read }));
vi.mock("@/lib/storage/agent-file-queue", async (importOriginal) => ({
  ...await importOriginal<typeof import("@/lib/storage/agent-file-queue")>(),
  pollFileAgent: mocks.poll,
}));

import { POST } from "../route";

const token = "vcf_0123456789abcdef_" + "a".repeat(64);
const tokenHash = createHash("sha256").update(token).digest("hex");
const rootIdentity = "v2:" + "b".repeat(64);
const receipt = { id: "job", result: { offset: 42, digest: "c".repeat(64) } };
const message = { rootIdentity, writable: true, receipt, deliveryVersion: 2 };

function request(authorization = "Bearer " + token) {
  return new Request("https://hub.test/api/agent/v1/files", { method: "POST", headers: { authorization } });
}

describe("file Agent polling", () => {
  beforeEach(() => {
    vi.resetAllMocks();
    mocks.rate.mockResolvedValue({ allowed: true });
    mocks.lookup.mockResolvedValue({ id: "share" });
    mocks.read.mockResolvedValue(Buffer.from(JSON.stringify(message)));
  });

  it("rejects throttled requests before credential lookup or body buffering", async () => {
    mocks.rate.mockResolvedValue({ allowed: false });
    expect((await POST(request())).status).toBe(429);
    expect(mocks.lookup).not.toHaveBeenCalled();
    expect(mocks.read).not.toHaveBeenCalled();
  });

  it("rejects malformed and unpaired credentials before reading any file data", async () => {
    expect((await POST(request("Bearer invalid"))).status).toBe(401);
    expect(mocks.lookup).not.toHaveBeenCalled();
    mocks.lookup.mockResolvedValue(null);
    expect((await POST(request())).status).toBe(401);
    expect(mocks.lookup).toHaveBeenCalledWith({ where: { tokenHash }, select: { id: true } });
    expect(mocks.read).not.toHaveBeenCalled();
    expect(mocks.poll).not.toHaveBeenCalled();
  });

  it("rejects over-limit bodies and unexpected receipt fields without claiming work", async () => {
    mocks.read.mockRejectedValueOnce(new Error("body too large"));
    expect((await POST(request())).status).toBe(400);
    const invalid = { ...message, receipt: { id: "job", result: { offset: 0, extra: true } } };
    mocks.read.mockResolvedValueOnce(Buffer.from(JSON.stringify(invalid)));
    expect((await POST(request())).status).toBe(400);
    expect(mocks.poll).not.toHaveBeenCalled();
  });

  it("passes the receipt and delivery version unchanged and returns the bare uncached reply", async () => {
    const input = request();
    const reply = { call: { id: "next", payload: { op: "stat" } } };
    mocks.poll.mockResolvedValue(reply);
    const response = await POST(input);
    expect(mocks.read).toHaveBeenCalledWith(input, 2 * 1024 * 1024);
    expect(mocks.poll).toHaveBeenCalledWith(tokenHash, rootIdentity, true, receipt, 2);
    expect(response.status).toBe(200);
    expect(response.headers.get("cache-control")).toBe("no-store");
    expect(await response.json()).toEqual(reply);
  });

  it("allows an unversioned poll and rejects an identity revoked before claim", async () => {
    mocks.read.mockResolvedValue(Buffer.from(JSON.stringify({ rootIdentity, writable: false })));
    mocks.poll.mockResolvedValue(null);
    const response = await POST(request());
    expect(mocks.poll).toHaveBeenCalledWith(tokenHash, rootIdentity, false, undefined, undefined);
    expect(response.status).toBe(401);
    expect(await response.text()).toBe("");
  });
});
