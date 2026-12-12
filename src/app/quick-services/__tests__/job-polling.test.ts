import { act } from "@testing-library/react";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { renderHookWithI18n } from "@/lib/i18n/__tests__/test-helpers";
import { jobVisibilityWhere } from "@/lib/job/visibility";
import type { QuickServiceJobState } from "@/lib/quick-service/job-status-query";
import { readJobStates } from "../job-states";
import { useQuickServiceActions } from "../use-quick-service-actions";

const { authorize, findMany, submit, addToast } = vi.hoisted(() => ({
  authorize: vi.fn(), findMany: vi.fn(), submit: vi.fn(), addToast: vi.fn(),
}));
vi.mock("@/lib/auth/require-api-permission", () => ({ requireApiPermission: authorize }));
vi.mock("next/navigation", () => ({ useRouter: () => ({ refresh: vi.fn() }) }));
vi.mock("@/lib/db", () => ({ prisma: { job: { findMany }, server: { findMany: async () => [{ id: "node" }] } } }));
import { POST } from "@/app/api/quick-services/job-states/route";
vi.mock("@/lib/http/api-client", () => ({ api: {
  patch: submit,
  post: async (path: string, body: unknown, { signal }: { signal: AbortSignal }) => {
    const response = await POST(new Request(`http://local${path}`, { method: "POST", body: JSON.stringify(body), signal }));
    expect(response.status).toBe(200);
    return response.json();
  },
} }));
vi.mock("@/components/toast-provider", () => ({
  useToast: () => ({ addToast }),
  ToastProvider: ({ children }: { children: React.ReactNode }) => children,
}));

const fetchCatalog = vi.fn(async () => undefined);
const fetchSources = async () => undefined;

async function advance(ms: number) {
  await act(async () => { await vi.advanceTimersByTimeAsync(ms); });
}

describe("queued lifecycle job polling", () => {
  beforeEach(() => {
    vi.useFakeTimers();
    vi.clearAllMocks();
  });
  afterEach(() => vi.useRealTimers());

  it("follows all 21 jobs through the scoped reader, masks teammates' errors and retires terminal jobs", async () => {
    const session = { userId: "viewer", roles: [], currentTeamId: "team" };
    authorize.mockResolvedValue({ session });
    const ids = Array.from({ length: 21 }, (_, index) => `job_${index + 1}`);
    const rows = new Map(ids.map(id => [id, {
      id, status: "RUNNING", payload: { action: "start", slug: id, serverId: "node" },
      createdBy: id === "job_1" ? "viewer" : "teammate",
      errorMessage: id === "job_1" ? "own failure" : "private output",
    }]));
    findMany.mockImplementation(({ where }) => where.AND[0].id.in.flatMap((id: string) => rows.get(id) ?? []));
    const reader = vi.fn(readJobStates);
    const { result } = renderHookWithI18n(() => useQuickServiceActions({
      fetchCatalog, fetchSources, fetchJobStates: reader,
    }), { locale: "en" });
    await act(async () => {
      for (const jobId of ids) {
        submit.mockResolvedValueOnce({ queued: true, jobId });
        await result.current.doAction(jobId, "start");
      }
    });
    await advance(1_500);
    expect(authorize).toHaveBeenCalledWith("docker:manage");
    const scope = jobVisibilityWhere(session, "service");
    expect(findMany.mock.calls.map(([query]) => query.where)).toEqual([
      { AND: [{ id: { in: ids.slice(0, 20) }, type: "quick_service.lifecycle" }, scope] },
      { AND: [{ id: { in: ["job_21"] }, type: "quick_service.lifecycle" }, scope] },
    ]);
    expect(result.current.pendingJobs.map(job => job.jobId)).toEqual(ids);
    expect(result.current.pendingJobs.every(job => job.status === "running")).toBe(true);

    addToast.mockClear();
    for (const row of rows.values()) row.status = "COMPLETED";
    rows.get("job_1")!.status = "FAILED";
    rows.get("job_2")!.status = "CANCELLED";
    rows.delete("job_3"); // The job left the viewer's scope.
    rows.get("job_21")!.status = "RUNNING";
    await advance(3_000);
    expect(result.current.pendingJobs.map(job => job.jobId)).toEqual(["job_21"]);
    expect(result.current.isBusy("job_21")).toBe(true);
    expect(addToast).toHaveBeenCalledTimes(19);
    expect(addToast.mock.calls.map(call => call[1])).toContain("job_1: start failed: own failure");
    expect(addToast.mock.calls.map(call => call[1])).toContain("job_2: start was cancelled.");

    rows.get("job_21")!.status = "FAILED";
    await advance(3_000);
    expect(reader.mock.calls.at(-1)?.[0]).toEqual(["job_21"]);
    expect(addToast.mock.calls.at(-1)?.[1]).toBe("job_21: start failed. See the task center for details.");
    expect(JSON.stringify(addToast.mock.calls)).not.toContain("private output");
    expect(result.current.pendingJobs).toEqual([]);
    expect(result.current.isBusy("job_21")).toBe(false);
    await advance(60_000);
    expect(reader).toHaveBeenCalledTimes(3);
    expect(submit).toHaveBeenCalledTimes(21);
  });

  it("aborts superseded and unmounted reads and discards late results", async () => {
    const oldRequest = Promise.withResolvers<QuickServiceJobState[]>();
    const nextRequest = Promise.withResolvers<QuickServiceJobState[]>();
    const oldReader = vi.fn<typeof readJobStates>().mockReturnValue(oldRequest.promise);
    const nextReader = vi.fn<typeof readJobStates>().mockReturnValue(nextRequest.promise);
    const { result, rerender, unmount } = renderHookWithI18n(
      (fetchJobStates: typeof readJobStates) => useQuickServiceActions({ fetchCatalog, fetchSources, fetchJobStates }),
      { initialProps: oldReader },
    );
    submit.mockResolvedValueOnce({ queued: true, jobId: "job" });
    await act(async () => { await result.current.doAction("demo", "start"); });
    await advance(1_500);
    rerender(nextReader);
    expect(oldReader.mock.calls[0]![1].aborted).toBe(true);
    expect(nextReader).toHaveBeenCalledOnce();
    const late = { id: "job", status: "failed" as const, action: "start", slug: "demo", error: "stale" };
    await act(async () => { oldRequest.resolve([late]); });
    expect(result.current.isBusy("demo")).toBe(true);
    unmount();
    expect(nextReader.mock.calls[0]![1].aborted).toBe(true);
    await act(async () => { nextRequest.resolve([late]); });
    expect(addToast).toHaveBeenCalledOnce();
    expect(fetchCatalog).not.toHaveBeenCalled();
  });
});
