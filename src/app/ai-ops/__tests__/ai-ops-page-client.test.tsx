import { act, fireEvent, screen, waitFor, within } from "@testing-library/react";
import userEvent from "@testing-library/user-event";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";

import type { AiOpsLogRecord, AiOpsMode, AiOpsStatus } from "@/lib/ai/ops/types";
import type { AiOpsSummary } from "@/lib/ai/ops/service";
import { renderWithI18n as render } from "@/lib/i18n/__tests__/test-helpers";

import { AiOpsPageClient } from "../ai-ops-page-client";

const initialSummary: AiOpsSummary = {
  total: 0,
  byStatus: {
    ok: 0,
    error: 0,
    warning: 0,
    skipped: 0,
    running: 0,
  } satisfies Record<AiOpsStatus, number>,
  byMode: {
    recommendation: 0,
    autonomous: 0,
  } satisfies Record<AiOpsMode, number>,
  lastScanAt: null,
  lastErrorAt: null,
};

const initialSettings = {
  mode: "recommendation" as const,
  providerId: null,
  scanScheduleHour: 2,
};

const initialLogs: AiOpsLogRecord[] = [];

function makeLogWithAction(id = "log-1"): AiOpsLogRecord {
  return {
    id,
    createdAt: "2026-06-18T00:00:00.000Z",
    updatedAt: "2026-06-18T00:00:00.000Z",
    mode: "recommendation",
    triggerType: "manual",
    status: "ok",
    findings: [],
    actions: [
      {
        id: `action-${id}`,
        action: "noop",
        risk: "low",
        requiresApproval: false,
        reason: "smoke",
      },
    ],
    notes: null,
    errorMessage: null,
    providerId: null,
    startedAt: null,
    completedAt: null,
    durationMs: 10,
    triggeredById: null,
  };
}

const addToast = vi.fn();

const api = vi.hoisted(() => ({ get: vi.fn(), post: vi.fn(), patch: vi.fn() }));
vi.mock("@/lib/http/api-client", () => ({ api }));

vi.mock("@/components/toast-provider", () => ({
  useToast: () => ({
    toasts: [],
    addToast,
    removeToast: vi.fn(),
  }),
  ToastProvider: ({ children }: { children: React.ReactNode }) => children,
}));


const header = { title: "AI 运维" };

describe("AiOpsPageClient conditional render audit", () => {
  beforeEach(() => {
    api.get.mockReset();
    api.post.mockReset();
    api.patch.mockReset();
  });
  afterEach(() => {
    vi.clearAllMocks();
  });

  it("shows the recorded model analysis and distinguishes scans with only rule results", () => {
    const log = makeLogWithAction();
    log.providerAnalysis = "First check the backup.\nThen check the disk.";
    log.providerHealth = {
      state: "success", providerName: "On call", model: "ops", configurationVersion: "1",
      consecutiveFailures: 0, failureKind: null, httpStatus: null, retryAt: null,
    };
    render(<AiOpsPageClient initialSummary={initialSummary} initialLogs={[log, makeLogWithAction("rules")]}
      initialHasMore={false} initialTotal={2} initialSettings={initialSettings} canManage={false} />);
    expect(screen.getByText("On call · ops")).toBeTruthy();
    expect(screen.getByText(/First check the backup/)).toBeTruthy();
    fireEvent.click(screen.getAllByRole("button", { name: "查看详情" })[1]!);
    expect(screen.getByText(/仅有内置规则/)).toBeTruthy();
    expect(screen.queryByText(/First check the backup/)).toBeNull();
  });

  it("hides the trigger scan button when canManage is false", async () => {
    render(
      <AiOpsPageClient
        header={header}
        initialSummary={initialSummary}
        initialLogs={initialLogs}
        initialHasMore={false}
        initialTotal={0}
        initialSettings={initialSettings}
        canManage={false}
      />,
    );

    await waitFor(() => {
      expect(
        screen.queryByRole("button", { name: /立即扫描|触发扫描/i }),
      ).toBeNull();
    });
  });

  it("keeps reading the list after a scan was queued, until that scan's log has finished", async () => {
    // The worker runs a queued scan some seconds later and a provider's analysis can take a minute or two.
    // The page read the list once more after 15 seconds, usually before the log existed.
    vi.useFakeTimers();
    try {
      const finished = makeLogWithAction("log-new");
      const running: AiOpsLogRecord = { ...finished, status: "running" };
      let listReads = 0;
      api.post.mockResolvedValue({ triggered: true, queued: true, jobId: "scan-job", latestLog: null });
      api.get.mockImplementation(async (url: string) => {
        if (url.startsWith("/api/ai/ops/logs")) {
          listReads += 1;
          const logs = listReads === 1 ? [running] : [finished];
          return { logs, total: logs.length, hasMore: false };
        }
        if (listReads > 1) expect(url).toContain("jobId=scan-job");
        return { summary: initialSummary, jobStatus: listReads < 3 ? "PENDING" : "COMPLETED" };
      });
      render(
        <AiOpsPageClient
          header={header}
          initialSummary={initialSummary}
          initialLogs={initialLogs}
          initialHasMore={false}
          initialTotal={0}
          initialSettings={initialSettings}
          canManage={true}
        />,
      );

      // The header's command (the empty history offers the same one).
      fireEvent.click(screen.getAllByRole("button", { name: /立即扫描|触发扫描/i })[0]!);
      await act(() => vi.advanceTimersByTimeAsync(0));
      expect(listReads).toBe(1); // right after the request: nothing yet
      await act(() => vi.advanceTimersByTimeAsync(5_000));
      expect(listReads).toBe(2); // the scan's log, still running
      await act(() => vi.advanceTimersByTimeAsync(5_000));
      expect(listReads).toBe(3); // finished
      await act(() => vi.advanceTimersByTimeAsync(60_000));
      expect(listReads).toBe(3); // and the page stops asking
    } finally {
      vi.useRealTimers();
    }
  });

  it.each([false, true])("tracks the completed job even with another newer scan (manual selection %s)", async (chooseOther) => {
    vi.useFakeTimers();
    try {
      const logs = ["old", "other", "requested", "newer"].map((id) => ({ ...makeLogWithAction(id), providerAnalysis: id }));
      api.post.mockResolvedValue({ triggered: true, jobId: "job" });
      api.get.mockImplementation(async (url: string) => url.includes("logs?")
        ? { logs: [...logs].reverse(), total: 4, hasMore: false }
        : { summary: initialSummary, jobStatus: "COMPLETED", logId: "requested" });
      render(<AiOpsPageClient header={header} initialSummary={initialSummary} initialLogs={logs.slice(0, 2)}
        initialHasMore={false} initialTotal={2} initialSettings={initialSettings} canManage />);
      fireEvent.click(screen.getByRole("button", { name: "立即扫描" }));
      await act(() => vi.advanceTimersByTimeAsync(0));
      if (chooseOther) fireEvent.click(screen.getAllByRole("button", { name: "查看详情" })[2]!);
      await act(() => vi.advanceTimersByTimeAsync(5000));
      const detail = within(screen.getByLabelText("ai-ops-detail"));
      if (chooseOther) {
        expect(detail.getByText("other")).toBeTruthy();
        fireEvent.click(screen.getByRole("button", { name: "查看本次结果" }));
      }
      expect(detail.getByText("requested")).toBeTruthy();
      expect(detail.getByText(/建议模式 · 手动/)).toBeTruthy();
    } finally {
      vi.useRealTimers();
    }
  });

  it("renders the trigger scan button when canManage is true", async () => {
    render(
      <AiOpsPageClient
        header={header}
        initialSummary={initialSummary}
        initialLogs={initialLogs}
        initialHasMore={false}
        initialTotal={0}
        initialSettings={initialSettings}
        canManage={true}
      />,
    );

    // In the page header, and offered again by the empty history.
    const scans = await screen.findAllByRole("button", { name: /立即扫描|触发扫描/i });
    expect(scans).toHaveLength(2);
    expect(scans[0]!.closest("[data-page-header]")).not.toBeNull();
  });

  it("shows the settings mode select only when canManage is true", async () => {
    // The settings card is wrapped in `{canManage && (...)}`, so when
    // canManage is false the entire <select> is absent from the DOM.
    // We probe for the <select> element directly rather than the option
    // text (which is localized) so the assertion stays locale-agnostic.
    const { rerender } = render(
      <AiOpsPageClient
        header={header}
        initialSummary={initialSummary}
        initialLogs={initialLogs}
        initialHasMore={false}
        initialTotal={0}
        initialSettings={initialSettings}
        canManage={false}
      />,
    );

    // Three <select> elements are part of the filter toolbar (mode / status
    // / triggerType). The settings card's mode <select> is only present
    // when canManage is true.
    expect(document.querySelectorAll("select").length).toBe(3);

    rerender(
      <AiOpsPageClient
        header={header}
        initialSummary={initialSummary}
        initialLogs={initialLogs}
        initialHasMore={false}
        initialTotal={0}
        initialSettings={initialSettings}
        canManage={true}
      />,
    );

    // After enabling canManage, the settings card adds mode + provider selects.
    await waitFor(() => {
      expect(document.querySelectorAll("select").length).toBe(5);
    });
  });

  it.each([["COMPLETED", "已完成"], ["FAILED", "失败"]] as const)("shows a read-only %s receipt after reopening a scan", (jobStatus, label) => {
    const log = makeLogWithAction();
    log.actions = [{ id: "disk", action: "alert.evaluate", risk: "high", requiresApproval: true,
      approved: true, approvedByName: "On call", approvedAt: log.createdAt, executed: true, executedAt: log.createdAt,
      jobId: "evaluation", jobStatus }];
    render(<AiOpsPageClient initialSummary={initialSummary} initialLogs={[log]} initialHasMore={false}
      initialTotal={1} initialSettings={initialSettings} canManage />);
    const detail = within(screen.getByLabelText("ai-ops-detail"));
    expect(detail.queryByRole("button")).toBeNull();
    expect(detail.getByText(/On call/)).toBeTruthy();
    expect(detail.getByText(label)).toBeTruthy();
    expect(detail.getByRole("link").getAttribute("href")).toBe("/operation-tasks?task=job%3Aevaluation");
  });

  it("hides the per-action execute buttons when canManage is false", async () => {
    const logsWithAction = [makeLogWithAction()];

    render(
      <AiOpsPageClient
        header={header}
        initialSummary={initialSummary}
        initialLogs={logsWithAction}
        initialHasMore={false}
        initialTotal={1}
        initialSettings={initialSettings}
        canManage={false}
      />,
    );

    // No execute button rendered for the read-only viewer.
    // The detail panel is identified via `aria-label="ai-ops-detail"`.
    const detail = await screen.findByLabelText("ai-ops-detail");
    await waitFor(() => {
      expect(within(detail).queryByRole("button", { name: /^执行$/i })).toBeNull();
    });
  });

  it("renders the per-action execute button when canManage is true", async () => {
    const logsWithAction = [makeLogWithAction()];

    render(
      <AiOpsPageClient
        header={header}
        initialSummary={initialSummary}
        initialLogs={logsWithAction}
        initialHasMore={false}
        initialTotal={1}
        initialSettings={initialSettings}
        canManage={true}
      />,
    );

    // Scope the lookup to the per-action panel — the save settings button
    // also renders with text "执行" so a document-wide findByRole would
    // match multiple elements.
    const detail = await screen.findByLabelText("ai-ops-detail");
    expect(
      await within(detail).findByRole("button", { name: /^执行$/i }),
    ).toBeInTheDocument();
  });

  it("confirms the notification impact before it submits an action", async () => {
    const user = userEvent.setup();
    const log = makeLogWithAction();
    log.actions[0]!.action = "alert.evaluate";
    render(<AiOpsPageClient initialSummary={initialSummary} initialLogs={[log]} initialHasMore={false}
      initialTotal={1} initialSettings={initialSettings} canManage />);
    await user.click(screen.getByRole("button", { name: "执行" }));
    expect(screen.getByText(/可能发送通知/)).toBeTruthy();
    expect(api.post).not.toHaveBeenCalled();
    await user.click(screen.getByRole("button", { name: "确认执行" }));
    expect(api.post).toHaveBeenCalledWith("/api/ai/ops/logs/log-1/execute", { actionId: "action-log-1" });
  });

  it("runs an action an older scan wanted approved first like any other, with no approval to give", async () => {
    const user = userEvent.setup();
    const log = makeLogWithAction();
    Object.assign(log.actions[0]!, { action: "alert.evaluate", risk: "high", requiresApproval: true });
    render(<AiOpsPageClient initialSummary={initialSummary} initialLogs={[log]} initialHasMore={false}
      initialTotal={1} initialSettings={initialSettings} canManage />);
    expect(screen.queryByRole("button", { name: "批准" })).toBeNull();
    await user.click(screen.getByRole("button", { name: "执行" }));
    await user.click(screen.getByRole("button", { name: "确认执行" }));
    expect(api.post).toHaveBeenCalledWith("/api/ai/ops/logs/log-1/execute", { actionId: "action-log-1" });
  });

  it("loads the next history page from the API", async () => {
    const user = userEvent.setup();
    api.get.mockImplementation(async (input: string) => {
      if (input.startsWith("/api/ai/ops/logs?")) {
        return { logs: [makeLogWithAction("log-21")], total: 21, hasMore: false };
      }
      return { summary: initialSummary };
    });

    render(
      <AiOpsPageClient
        header={header}
        initialSummary={{ ...initialSummary, total: 21 }}
        initialLogs={[makeLogWithAction()]}
        initialHasMore
        initialTotal={21}
        initialSettings={initialSettings}
        canManage={false}
      />,
    );

    await user.click(screen.getByRole("button", { name: "下一页" }));
    await waitFor(() => {
      expect(api.get).toHaveBeenCalledWith(expect.stringContaining("offset=20"), { signal: expect.any(AbortSignal) });
      expect(screen.getByText("显示 21–21，共 21 条")).toBeInTheDocument();
    });
  });

  it("refreshes the page on screen after a page turn that failed", async () => {
    const user = userEvent.setup();
    api.get.mockImplementation(async (url: string) => {
      if (url.includes("offset=20")) throw new Error("offline");
      return url.startsWith("/api/ai/ops/logs") ? { logs: [makeLogWithAction()], total: 21, hasMore: true } : { summary: initialSummary };
    });
    render(<AiOpsPageClient header={header} initialSummary={{ ...initialSummary, total: 21 }} initialLogs={[makeLogWithAction()]}
      initialHasMore initialTotal={21} initialSettings={initialSettings} canManage={false} />);
    await user.click(screen.getByRole("button", { name: "下一页" }));
    await waitFor(() => expect(addToast).toHaveBeenCalledWith("error", expect.stringContaining("offline")));
    await user.click(screen.getByRole("button", { name: "刷新" }));
    await waitFor(() => expect(api.get).toHaveBeenCalledWith(expect.stringContaining("offset=0"), expect.anything()));
    expect(addToast).toHaveBeenCalledOnce();
  });

  // Every failure read "…: Error: status=403": the answer was taken raw and its message thrown away.
  it("says why a request failed in the server's words", async () => {
    const user = userEvent.setup();
    const refuse = (message: string) => Promise.reject(Object.assign(new Error(message), { name: "ApiError", status: 403 }));
    api.post.mockImplementation((url: string) => {
      if (url === "/api/ai/ops/scan") return refuse("AI 运维尚未配置模型提供方");
      if (url.endsWith("/execute")) return refuse("该推荐项已执行过");
      return refuse("unexpected");
    });
    api.patch.mockImplementation(() => refuse("自主模式需要管理员权限"));
    api.get.mockImplementation((url: string) => {
      if (url.startsWith("/api/ai/ops/logs?")) return refuse("缺少权限：ai:use");
      return Promise.resolve({ summary: initialSummary });
    });
    render(
      <AiOpsPageClient
        header={header}
        initialSummary={{ ...initialSummary, total: 21 }}
        initialLogs={[makeLogWithAction()]}
        initialHasMore
        initialTotal={21}
        initialSettings={initialSettings}
        canManage
      />,
    );

    await user.click(screen.getByRole("button", { name: /立即扫描|触发扫描/i }));
    await waitFor(() => expect(addToast).toHaveBeenLastCalledWith("error", "扫描触发失败：AI 运维尚未配置模型提供方"));

    await user.click(screen.getByRole("button", { name: "保存" }));
    await waitFor(() => expect(addToast).toHaveBeenLastCalledWith("error", "保存设置失败：自主模式需要管理员权限"));

    const detail = await screen.findByLabelText("ai-ops-detail");
    await user.click(await within(detail).findByRole("button", { name: /^执行$/i }));
    await user.click(screen.getByRole("button", { name: "确认执行" }));
    await waitFor(() => expect(addToast).toHaveBeenLastCalledWith("error", "执行推荐项失败：该推荐项已执行过"));

    await user.click(screen.getByRole("button", { name: "下一页" }));
    await waitFor(() => expect(addToast).toHaveBeenLastCalledWith("error", "加载 AI 运维记录失败：缺少权限：ai:use"));
  });

  it("names a provider chosen by another administrator and sends it only when it is changed", async () => {
    // It was listed by its id, and sent back with every save, which the server refused as "not yours".
    const user = userEvent.setup();
    api.patch.mockImplementation(async (_url: string, body: Record<string, unknown>) => ({
      mode: "autonomous", providerId: "prov-other", scanScheduleHour: 3, ...body,
    }));
    render(
      <AiOpsPageClient
        header={header}
        initialSummary={initialSummary}
        initialLogs={initialLogs}
        initialHasMore={false}
        initialTotal={0}
        initialSettings={{ ...initialSettings, providerId: "prov-other" }}
        providerOptions={[{ id: "prov-mine", name: "My OpenAI", defaultModel: "gpt-x" }]}
        storedProvider={{ id: "prov-other", name: "Team Claude", defaultModel: "claude-y", available: true, approved: true }}
        canManage
      />,
    );
    const provider = screen.getByRole("combobox", { name: "AI 提供商" });
    expect(within(provider).getByRole("option", { name: "Team Claude · claude-y（由其他管理员配置）" })).toBeDisabled();
    expect(provider).toHaveValue("prov-other");

    await user.selectOptions(screen.getByRole("combobox", { name: "运行模式" }), "autonomous");
    await user.click(screen.getByRole("button", { name: "保存" }));
    await waitFor(() => expect(api.patch).toHaveBeenCalledWith("/api/ai/ops/settings", { mode: "autonomous" }));

    await user.selectOptions(provider, "prov-mine");
    await user.click(screen.getByRole("button", { name: "保存" }));
    await waitFor(() => expect(api.patch).toHaveBeenLastCalledWith("/api/ai/ops/settings", { mode: "autonomous", providerId: "prov-mine" }));
  });

  it("tells a reader which provider is configured by its name, and when it is gone", () => {
    const view = render(
      <AiOpsPageClient initialSummary={initialSummary} initialLogs={initialLogs} initialHasMore={false} initialTotal={0}
        initialSettings={{ ...initialSettings, providerId: "prov-other" }}
        storedProvider={{ id: "prov-other", name: "Team Claude", defaultModel: "claude-y", available: true, approved: true }}
        canManage={false} />,
    );
    expect(within(screen.getByLabelText("ai-ops-settings")).getByText("Team Claude · claude-y")).toBeInTheDocument();
    view.unmount();

    render(
      <AiOpsPageClient initialSummary={initialSummary} initialLogs={initialLogs} initialHasMore={false} initialTotal={0}
        initialSettings={{ ...initialSettings, providerId: "prov-gone" }}
        storedProvider={{ id: "prov-gone", name: null, defaultModel: null, available: false, approved: false }}
        canManage={false} />,
    );
    expect(within(screen.getByLabelText("ai-ops-settings")).getByText("prov-gone（已停用或已删除，扫描只用内置检查）")).toBeInTheDocument();
  });

  describe("while the scan runs without its AI analysis", () => {
    const own = [{ id: "prov-mine", name: "My OpenAI", defaultModel: "gpt-x" }];
    const show = (storedProvider: { id: string; name: string | null; defaultModel: string | null; available: boolean; approved: boolean }, canManage = true) => render(
      <AiOpsPageClient initialSummary={initialSummary} initialLogs={initialLogs} initialHasMore={false} initialTotal={0}
        initialSettings={{ ...initialSettings, providerId: storedProvider.id }} providerOptions={canManage ? own : []}
        storedProvider={storedProvider} canManage={canManage} />,
    );
    const notice = () => screen.queryByText("AI 分析已暂停")?.closest<HTMLElement>("[data-ai-ops-paused]") ?? null;

    it("says so and approves the provider again on the spot", async () => {
      api.patch.mockResolvedValue({ mode: "recommendation", providerId: "prov-mine", scanScheduleHour: 3 });
      show({ id: "prov-mine", name: "My OpenAI", defaultModel: "gpt-x", available: true, approved: false });
      expect(notice()).toHaveTextContent("“My OpenAI”需要重新授权");
      await userEvent.click(within(notice()!).getByRole("button", { name: "重新授权" }));
      await waitFor(() => expect(notice()).toBeNull());
      expect(api.patch).toHaveBeenCalledWith("/api/ai/ops/settings", expect.objectContaining({ providerId: "prov-mine", reauthorizeProvider: true }));
    });

    it("keeps saying so when the approval fails", async () => {
      api.patch.mockRejectedValue(new Error("offline"));
      show({ id: "prov-mine", name: "My OpenAI", defaultModel: "gpt-x", available: true, approved: false });
      await userEvent.click(within(notice()!).getByRole("button", { name: "重新授权" }));
      await waitFor(() => expect(addToast).toHaveBeenCalledWith("error", expect.stringContaining("保存设置失败")));
      expect(notice()).not.toBeNull();
    });

    it("leaves the approval of a colleague's provider to its owner, and asks for another when it is gone", () => {
      const view = show({ id: "prov-other", name: "Team Claude", defaultModel: "claude-y", available: true, approved: false });
      expect(notice()).toHaveTextContent("需要由它的所有者重新授权");
      expect(within(notice()!).queryByRole("button")).toBeNull();
      view.unmount();
      show({ id: "prov-gone", name: null, defaultModel: null, available: false, approved: false });
      expect(notice()).toHaveTextContent("已停用或已删除");
    });

    it("says nothing while the provider is approved", () => {
      show({ id: "prov-mine", name: "My OpenAI", defaultModel: "gpt-x", available: true, approved: true });
      expect(notice()).toBeNull();
    });
  });

  it("shows the logs of the latest filter even if an earlier filter's answer arrives later", async () => {
    // The "ok" query answered after the "error" one and replaced the
    // list, while the filter still read "error".
    const okLog = { ...makeLogWithAction("log-ok"), status: "ok" as const };
    const errorLog = { ...makeLogWithAction("log-error"), status: "error" as const };
    let releaseOk: () => void = () => undefined;
    const json = (body: unknown) => body;
    api.get.mockImplementation((url: string) => {
      if (url.startsWith("/api/ai/ops/summary")) return Promise.resolve(json({ summary: initialSummary }));
      if (url.includes("status=ok")) return new Promise((resolve) => { releaseOk = () => resolve(json({ logs: [okLog], total: 1, hasMore: false })); });
      return Promise.resolve(json({ logs: [errorLog], total: 1, hasMore: false }));
    });
    const user = userEvent.setup();
    render(
      <AiOpsPageClient initialSummary={initialSummary} initialLogs={[]} initialHasMore={false} initialTotal={0} initialSettings={initialSettings} canManage={false} />,
    );
    const status = screen.getByRole("combobox", { name: "按状态筛选" });
    await user.selectOptions(status, "ok");
    await user.selectOptions(status, "error");
    const rowStatuses = () => screen.queryAllByRole("row").slice(1).map((row) => row.querySelectorAll("td")[3]?.textContent);
    await waitFor(() => expect(rowStatuses()).toEqual(["失败"]));
    await act(async () => releaseOk());
    expect(rowStatuses()).toEqual(["失败"]);
  });
});
