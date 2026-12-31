import { act, screen } from "@testing-library/react";
import { describe, expect, it, vi } from "vitest";
import { renderWithI18n } from "@/lib/i18n/__tests__/test-helpers";
import { api } from "@/lib/http/api-client";
import { encodeStructuredMessage } from "@/lib/i18n/structured-message";
import { JobEventsDialog } from "../job-events-dialog";

vi.mock("@/lib/http/api-client", () => ({ api: { get: vi.fn() } }));

function deferred() {
  let resolve!: (value: { events: ReturnType<typeof row>[] }) => void;
  const promise = new Promise<{ events: ReturnType<typeof row>[] }>((done) => { resolve = done; });
  return { promise, resolve };
}
function row(id: string) {
  return { id, jobId: id, type: "progress", level: "info", message: `message-${id}`, workerId: null, payload: null, createdAt: "2026-09-08T00:00:00Z" };
}

describe("job event messages", () => {
  it("links the triggering incident, playbook and reviewed command and distinguishes verification from resolution", async () => {
    const at = "2026-09-08T00:00:00Z";
    vi.mocked(api.get).mockReset().mockResolvedValue({ events: [], remediation: {
      serverName: "web", ruleName: "Disk pressure", playbookId: "cleanup", status: "completed", completedAt: at,
      incidentStatus: "OPEN", trigger: { triggeredAt: at, incidentId: "full/a", metric: "disk_usage", operator: "gte", value: 98, threshold: 90 },
      commands: [{ id: "run/a", at, status: "COMPLETED", review: { approved: true, by: "Ada", at } }],
      verification: { at, value: 64, stillTriggered: false },
    } });
    renderWithI18n(<JobEventsDialog open jobId="job" onClose={vi.fn()} />);
    expect(await screen.findByText(/64%.*已脱离触发范围/)).toBeInTheDocument();
    expect(screen.getByText("未处理")).toBeInTheDocument();
    expect(screen.getByText(/Ada.*批准/)).toBeInTheDocument();
    expect(screen.getByRole("link", { name: "Disk pressure" })).toHaveAttribute("href", "/alert-rules?incident=full%2Fa");
    expect(screen.getByRole("link", { name: /剧本/ })).toHaveAttribute("href", "/playbooks?highlight=cleanup");
    expect(screen.getByRole("link", { name: /提交命令/ })).toHaveAttribute("href", "/requests?requestId=run%2Fa");
  });

  it.each([
    ["zh", "正在扫描 nas-2（1/4）", "后台执行器 worker-1 已认领任务", "任务已完成"],
    ["en", "Scanning nas-2 (1/4)", "Background worker worker-1 claimed the task", "Task completed"],
  ] as const)("renders structured events and progress in %s", async (locale, progress, claimed, completed) => {
    const events = [
      { ...row("scan"), message: encodeStructuredMessage({
        code: "backend.stored.progress.scanNodeOf", params: { node: "nas-2", index: 1, total: 4 },
      }) },
      { ...row("claim"), type: "claimed", message: encodeStructuredMessage({
        code: "jobEventsDialog.message.claimed", params: { worker: "worker-1" },
      }) },
      { ...row("done"), type: "completed", message: encodeStructuredMessage({ code: "jobEventsDialog.message.completed" }) },
    ];
    vi.mocked(api.get).mockReset().mockResolvedValue({ events });
    renderWithI18n(<JobEventsDialog open jobId="job/1" onClose={vi.fn()} />, { locale });
    expect(await screen.findByText(progress)).toBeInTheDocument();
    expect(screen.getByText(claimed)).toBeInTheDocument();
    expect(screen.getByText(completed)).toBeInTheDocument();
    expect(api.get).toHaveBeenCalledWith("/api/jobs/job%2F1/events?limit=100", { signal: expect.any(AbortSignal) });
  });

  it("translates historical defaults only on the matching event type and preserves result payloads", async () => {
    const payload = { code: "jobEventsDialog.message.cancelled", detail: "custom result" };
    const events = [
      { ...row("completed"), type: "completed", message: "Task completed" },
      { ...row("cancelled"), type: "cancelled", message: "Task cancelled" },
      { ...row("recovered"), type: "recovered", message: "Background executor heartbeat expired; re-enqueued" },
      { ...row("failed"), type: "failed", message: "Background executor heartbeat expired after exhausting attempts" },
      { ...row("custom"), type: "completed", message: "Task completed with warnings", payload },
      { ...row("wrong-type"), type: "failed", message: "Task completed" },
      { ...row("enqueued"), type: "enqueued", payload: { type: "backup.create", priority: 0 } },
      { ...row("claimed"), type: "claimed", workerId: "host-7" },
    ];
    vi.mocked(api.get).mockReset().mockResolvedValue({ events });
    renderWithI18n(<JobEventsDialog open jobId="job" onClose={vi.fn()} />);
    expect(await screen.findByText("任务已完成")).toBeInTheDocument();
    expect(screen.getByText("任务已取消")).toBeInTheDocument();
    expect(screen.getByText("后台执行器心跳超时，任务已重新入队")).toBeInTheDocument();
    expect(screen.getByText("后台执行器心跳超时，任务已耗尽重试次数")).toBeInTheDocument();
    expect(screen.getByText("Task completed with warnings")).toBeInTheDocument();
    expect(screen.getByText(JSON.stringify(payload))).toBeInTheDocument();
    expect(screen.getByText("Task completed")).toBeInTheDocument();
    expect(screen.getByText("任务已入队（类型：backup.create，优先级：0）")).toBeInTheDocument();
    expect(screen.getByText("后台执行器 host-7 已认领任务")).toBeInTheDocument();
  });

  it("hides unknown codes and preserves truncated rows and arbitrary JSON output", async () => {
    const messages = [
      encodeStructuredMessage({ code: "future.job.outcome", params: { value: 0 } }),
      'vch:msg:1:{"code":',
      '{"code":"jobEventsDialog.message.completed"}',
    ];
    const events = messages.map((message, i) => ({ ...row(String(i)), type: "failed", message }));
    vi.mocked(api.get).mockReset().mockResolvedValue({ events });
    renderWithI18n(<JobEventsDialog open jobId="job" onClose={vi.fn()} />);
    expect(await screen.findByText("无法显示这条消息")).toBeInTheDocument();
    for (const message of messages.slice(1)) expect(screen.getByText(message)).toBeInTheDocument();
  });
});

describe("job event request ownership", () => {
  it("ignores late responses after switching tasks and aborts the old request", async () => {
    const first = deferred();
    const second = deferred();
    vi.mocked(api.get).mockReset().mockReturnValueOnce(first.promise).mockReturnValueOnce(second.promise);
    const onClose = vi.fn();
    const { rerender } = renderWithI18n(<JobEventsDialog open jobId="first" onClose={onClose} />);
    const firstSignal = vi.mocked(api.get).mock.calls[0]?.[1]?.signal;
    rerender(<JobEventsDialog open jobId="second" onClose={onClose} />);
    await act(async () => second.resolve({ events: [row("second")] }));
    await act(async () => first.resolve({ events: [row("first")] }));
    expect(screen.getByText("message-second")).toBeInTheDocument();
    expect(screen.queryByText("message-first")).not.toBeInTheDocument();
    expect(firstSignal?.aborted).toBe(true);
  });

  it("clears the previous task while loading and aborts on unmount", async () => {
    const pending = deferred();
    vi.mocked(api.get).mockReset().mockResolvedValueOnce({ events: [row("first")] }).mockReturnValueOnce(pending.promise);
    const onClose = vi.fn();
    const { rerender, unmount } = renderWithI18n(<JobEventsDialog open jobId="first" onClose={onClose} />);
    await screen.findByText("message-first");
    rerender(<JobEventsDialog open jobId="second" onClose={onClose} />);
    expect(screen.queryByText("message-first")).not.toBeInTheDocument();
    const signal = vi.mocked(api.get).mock.calls[1]?.[1]?.signal;
    unmount();
    expect(signal?.aborted).toBe(true);
    await act(async () => pending.resolve({ events: [row("second")] }));
  });
});
