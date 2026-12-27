import { encodeStructuredMessage } from "@/lib/i18n/structured-message";
import { beforeEach, describe, expect, it, vi } from "vitest";

import { customerSession, platformSession, routeSession } from "@/test/route-session-mock";

vi.mock("@/lib/auth/api-session", async () => {
  const { NextResponse } = await import("next/server");
  const unauthenticated = () => NextResponse.json({ error: "unauthenticated" }, { status: 401 });
  return {
    getApiSession: vi.fn(async () => routeSession.current),
    requireApiSession: vi.fn(async () => routeSession.current ?? unauthenticated()),
    isSessionPayload: (value: unknown) => !(value instanceof Response),
  };
});
vi.mock("@/lib/http/rate-limit-presets", () => ({
  GENERAL_WRITE_LIMIT: { maxRequests: 1000, windowMs: 60_000 },
  GENERAL_READ_LIMIT: { maxRequests: 1000, windowMs: 60_000 },
  AGENT_POLL_LIMIT: { maxRequests: 1000, windowMs: 60_000 },
  withRateLimit: vi.fn(async () => ({ allowed: true, retryAfterMs: 0 })),
  rateLimitResponse: vi.fn(() => new Response("rate limited", { status: 429 })),
}));

const mocks = vi.hoisted(() => ({ jobFindFirst: vi.fn(), listJobEvents: vi.fn() }));
vi.mock("@/lib/db", () => ({ prisma: { job: { findFirst: mocks.jobFindFirst } } }));
vi.mock("@/lib/job/events", async (original) => ({ ...((await original()) as Record<string, unknown>), listJobEvents: mocks.listJobEvents }));

const route = await import("../[id]/events/route");
const get = (url: string, id = "job_1") => route.GET(new Request(url), { params: Promise.resolve({ id }) });

describe("GET /api/jobs/[id]/events", () => {
  beforeEach(() => {
    vi.clearAllMocks();
    routeSession.current = customerSession(["task:read"]);
    mocks.jobFindFirst.mockResolvedValue({ id: "job_1" });
    mocks.listJobEvents.mockResolvedValue([{ id: "e1", jobId: "job_1", type: "progress", level: "info", message: "m", workerId: "w", payload: null, createdAt: new Date("2026-10-11T00:00:00Z") }]);
  });

  it("returns a readable playbook failure in both the journal line and its result", async () => {
    const summary = encodeStructuredMessage({ code: "backend.stored.playbookStepsFailed", params: { ok: 1, total: 2, failed: 1 } });
    mocks.jobFindFirst.mockResolvedValueOnce({ id: "job_1", type: "playbook.run" });
    mocks.listJobEvents.mockResolvedValueOnce([{ type: "failed", message: summary, payload: { summary, status: "failed" } }]);
    const body = await (await get("http://local/api/jobs/job_1/events")).json();
    expect(JSON.stringify(body)).not.toContain("vch:msg:");
    expect(body.events[0].message).toBe(body.events[0].payload.summary);
    expect(body.events[0].message).toContain("1");
  });

  it("renders the service result while leaving unrelated output alone", async () => {
    const logPreview = encodeStructuredMessage({ code: "backend.stored.qsStarted", params: { slug: "test-service" } });
    mocks.jobFindFirst.mockResolvedValueOnce({ id: "job_1", type: "quick_service.lifecycle" });
    mocks.listJobEvents.mockResolvedValueOnce([{ type: "completed", message: "Task completed", payload: { logPreview, status: "running" } }]);
    const body = await (await get("http://local/api/jobs/job_1/events")).json();
    expect(body.events[0].payload).toMatchObject({ logPreview: expect.stringContaining("test-service"), status: "running" });
    expect(JSON.stringify(body)).not.toContain("vch:msg:");
  });

  it("masks signed addresses in download event messages and nested results, including older rows", async () => {
    const url = "HTTPS://files.invalid/it's-private?signature=secret";
    const magnet = "magnet:?xt=urn:btih:private&tr=https%3A%2F%2Ftracker.invalid";
    const message = encodeStructuredMessage({ code: "backend.stored.downloadPrepare", params: {
      transfer: encodeStructuredMessage({ code: "backend.stored.transfer.direct" }), id: "archive " + url,
    } });
    const payload = { title: "Fetch " + url, attempts: 2, result: [{ source: magnet, finished: false }, null] };
    mocks.jobFindFirst.mockResolvedValueOnce({ id: "job_1", type: "download.execute" });
    mocks.listJobEvents.mockResolvedValueOnce([
      { type: "progress", message, payload },
      { type: "failed", message: "Failed " + magnet + " after redirect " + url, payload: null },
    ]);
    const body = await (await get("http://local/api/jobs/job_1/events")).json();
    expect(body.events).toMatchObject([
      { message: expect.stringContaining("archive [URL]"), payload: {
        title: "Fetch [URL]", attempts: 2, result: [{ source: "[URL]", finished: false }, null],
      } },
      { message: "Failed [URL] after redirect [URL]", payload: null },
    ]);
    expect(JSON.stringify(body)).not.toMatch(/vch:msg:|private|secret|tracker\.invalid/);
    expect(payload.title).toContain(url);
  });

  it("preserves addresses in unrelated job results", async () => {
    const payload = { reference: "https://example.test/docs" };
    mocks.jobFindFirst.mockResolvedValueOnce({ id: "job_1", type: "other" });
    mocks.listJobEvents.mockResolvedValueOnce([{ type: "completed", message: "Done", payload }]);
    const body = await (await get("http://local/api/jobs/job_1/events")).json();
    expect(body.events[0].payload).toEqual(payload);
  });

  it("a customer only sees events of jobs they created inside their tenant", async () => {
    const res = await get("http://local/api/jobs/job_1/events?limit=10");
    expect(res.status).toBe(200);
    expect(mocks.jobFindFirst).toHaveBeenCalledWith(expect.objectContaining({
      where: { id: "job_1", AND: [expect.objectContaining({ teamId: "team_1" }), { createdBy: "u_cust" }, { OR: expect.any(Array) }] },
    }));
    expect(mocks.listJobEvents).toHaveBeenCalledWith({ jobId: "job_1", limit: 10, beforeId: undefined });
    expect(await res.json()).toEqual({ jobId: "job_1", events: [expect.objectContaining({ id: "e1", createdAt: "2026-10-11T00:00:00.000Z" })] });
  });

  it("a platform manager is scoped by tenant filter only", async () => {
    routeSession.current = platformSession({ permissions: ["task:read", "team:manage"] });
    await get("http://local/api/jobs/job_1/events");
    expect(mocks.jobFindFirst).toHaveBeenCalledWith(expect.objectContaining({ where: expect.objectContaining({ id: "job_1" }) }));
    expect((mocks.jobFindFirst.mock.calls[0]![0] as { where: Record<string, unknown> }).where.AND).toBeUndefined();
  });

  it("rejects a bad limit, a blank id and an unknown job explicitly", async () => {
    expect((await get("http://local/api/jobs/job_1/events?limit=abc")).status).toBe(400);
    expect((await get("http://local/api/jobs/job_1/events?limit=0")).status).toBe(400);
    expect((await get("http://local/api/jobs/%20/events", " ")).status).toBe(400);
    mocks.jobFindFirst.mockResolvedValue(null);
    expect((await get("http://local/api/jobs/job_1/events")).status).toBe(404);
  });
});
