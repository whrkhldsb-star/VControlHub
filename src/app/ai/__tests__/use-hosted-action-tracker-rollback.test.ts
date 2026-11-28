import { act, renderHook } from "@testing-library/react";
import { beforeEach, describe, expect, it, vi } from "vitest";

const fetchMock = vi.hoisted(() => vi.fn());
vi.mock("@/lib/auth/csrf-client", () => ({ csrfFetch: fetchMock }));
vi.mock("@/lib/i18n/use-locale", () => ({ useI18n: () => ({ t: (key: string) => key }) }));

import { ApiError } from "@/lib/http/api-client-error";
import { useHostedActionTracker } from "../hooks/use-hosted-action-tracker";

function setup() {
  const addToast = vi.fn();
  const onRollbackRequested = vi.fn();
  const hook = renderHook(() => useHostedActionTracker({ activeConvId: "conv-1", messages: [], addToast, onRollbackRequested }));
  return { ...hook, addToast, onRollbackRequested };
}

describe("useHostedActionTracker — one-click config rollback", () => {
  beforeEach(() => fetchMock.mockReset());

  it("proposes the rollback (never runs it), then asks for the transcript to show the new card", async () => {
    fetchMock.mockResolvedValueOnce({ success: true, created: true, action: { id: "act-rb", status: "PENDING_APPROVAL" } });
    const { result, addToast, onRollbackRequested } = setup();
    await act(async () => { await result.current.rollback("act-src"); });
    expect(fetchMock).toHaveBeenCalledWith("/api/ai/hosted-actions/act-src/rollback-config", expect.objectContaining({ method: "POST", body: "{}" }));
    expect(result.current.rollbackById["act-src"]).toBe("requested");
    expect(addToast).toHaveBeenCalledWith("success", "aiPage.rollback.requested");
    expect(onRollbackRequested).toHaveBeenCalledWith({ sourceActionId: "act-src", rollbackActionId: "act-rb" });
  });

  it("sends force only when asked, and says when a rollback card was already open", async () => {
    fetchMock.mockResolvedValueOnce({ success: true, created: false, action: { id: "act-open" } });
    const { result, addToast } = setup();
    await act(async () => { await result.current.rollback("act-src", { force: true }); });
    expect(fetchMock.mock.calls[0]![1]).toMatchObject({ body: JSON.stringify({ force: true }) });
    expect(addToast).toHaveBeenCalledWith("success", "aiPage.rollback.alreadyOpen");
  });

  it("reports a refused rollback and lets it be tried again", async () => {
    fetchMock.mockRejectedValueOnce(new ApiError(400, { message: "Only a config change that completed successfully can be rolled back." }));
    const { result, addToast, onRollbackRequested } = setup();
    await act(async () => { await result.current.rollback("act-src"); });
    expect(result.current.rollbackById["act-src"]).toBe("failed");
    expect(addToast).toHaveBeenCalledWith("error", "Only a config change that completed successfully can be rolled back.");
    expect(onRollbackRequested).not.toHaveBeenCalled();
  });
});
