import { screen, waitFor, within } from "@testing-library/react";
import { renderWithI18n as render } from "@/lib/i18n/__tests__/test-helpers";
import userEvent from "@testing-library/user-event";
import { beforeEach, describe, expect, it, vi } from "vitest";

import { OperationTaskListClient } from "../operation-task-list-client";
import { api } from "@/lib/http/api-client";
import type { OperationTask } from "@/lib/operation-task/dto";
import { MORE_ACTIONS, openRowMenuItem } from "@/test/row-actions";

vi.mock("@/lib/http/api-client", () => ({ api: { get: vi.fn(), patch: vi.fn() } }));

const initialTasks: OperationTask[] = [
  {
    id: "command:cmd_1",
    source: "command",
    sourceId: "cmd_1",
    title: "重启服务",
    status: "pending",
    createdAt: "2026-01-01T00:00:00.000Z",
    updatedAt: "2026-01-01T00:00:00.000Z",
    actor: "alice",
    href: "/requests",
    workerId: "worker-1",
    workerHeartbeatAt: "2026-01-01T00:01:00.000Z",
    logPreview: ["systemctl restart app", "service restarted"],
  },
];
const initialSourceSummary = [{ source: "command" as const, total: 1, attention: 1, failed: 0, running: 0, pending: 1 }];
const initialFailureSummary = [{ reason: "执行超时", total: 1, sources: ["command" as const], latestTaskId: "command:cmd_1", latestTitle: "重启服务", latestAt: "2026-01-01T00:00:00.000Z" }];

describe("OperationTaskListClient", () => {
  beforeEach(() => {
    window.history.replaceState({}, "", "/operation-tasks");
    vi.clearAllMocks();
  });

  it("renders initial source aggregation counts", () => {
    render(<OperationTaskListClient initialTasks={initialTasks} initialSourceSummary={initialSourceSummary} initialFailureSummary={initialFailureSummary} />);

    const summary = screen.getByLabelText("来源聚合");
    expect(summary).toHaveTextContent("命令");
    expect(summary).toHaveTextContent("总计 1");
    expect(summary).toHaveTextContent("待处理 1");
    const failure = screen.getByLabelText("失败原因聚合");
    expect(failure).toHaveTextContent("执行超时");
    expect(failure).toHaveTextContent("最新：重启服务");
    expect(screen.getByLabelText("排序偏好")).toHaveValue("recent");
    expect(screen.getByLabelText("重启服务 的最近日志")).toHaveTextContent("systemctl restart app");
    expect(screen.getByLabelText("重启服务 的最近日志")).toHaveTextContent("service restarted");
  });

  it("[U5-16] tells an account that can start no task who makes tasks appear, not to start one", () => {
    render(<OperationTaskListClient initialTasks={[]} initialSourceSummary={[]} initialFailureSummary={[]} canReadDownloads />);
    expect(screen.getByText("暂无匹配任务。当前账号只能查看任务：有权限的同事发起部署、下载或定时命令后，会在这里汇总展示。")).toBeInTheDocument();
    expect(screen.queryByText(/发起.*后会在这里汇总展示/)).not.toBeInTheDocument();
  });

  it("names only the tasks this account can start in the empty list", () => {
    // A files account starts downloads; deployments and backups it cannot start are not offered as the way to fill the list.
    const { unmount } = render(<OperationTaskListClient initialTasks={[]} initialSourceSummary={[]} initialFailureSummary={[]} startableTaskKinds={["download"]} canReadDownloads />);
    expect(screen.getByText("暂无匹配任务，发起下载后会在这里汇总展示。")).toBeInTheDocument();
    unmount();
    render(<OperationTaskListClient initialTasks={[]} initialSourceSummary={[]} initialFailureSummary={[]} startableTaskKinds={["command", "deployment", "backup", "download"]} />);
    expect(screen.getByText("暂无匹配任务，发起命令、部署、平台备份或下载后会在这里汇总展示。")).toBeInTheDocument();
  });

  it("does not repeat the progress as a log, and writes the meta line once", () => {
    // A finished job's log preview is its progress: the row read "… · 100%" and then "最近日志 100%".
    const job: OperationTask = {
      id: "job:j1",
      source: "job",
      sourceId: "j1",
      title: "ITSM ticket.created",
      status: "completed",
      createdAt: "2026-01-01T00:00:00.000Z",
      updatedAt: "2026-01-01T00:00:00.000Z",
      actor: "system",
      progress: "100%",
      logPreview: ["100%"],
      taskType: "itsm.outbound",
    };
    const failed: OperationTask = { ...job, id: "job:j2", sourceId: "j2", title: "同步镜像", status: "failed", progress: "2/3", logPreview: ["2/3", "rsync exited with 23"] };
    render(<OperationTaskListClient initialTasks={[job, failed]} initialSourceSummary={[]} initialFailureSummary={[]} />);

    expect(screen.queryByLabelText("ITSM ticket.created 的最近日志")).not.toBeInTheDocument();
    const log = screen.getByLabelText("同步镜像 的最近日志");
    expect(log).toHaveTextContent("rsync exited with 23");
    expect(log).not.toHaveTextContent("2/3");
    expect(screen.getAllByText(/ · system · 100%$/)).toHaveLength(1);
  });

  it("surfaces refresh failures and keeps the existing task list visible", async () => {
    const actor = userEvent.setup();
    vi.mocked(api.get).mockRejectedValueOnce(new Error("任务中心刷新失败"));

    render(<OperationTaskListClient initialTasks={initialTasks} initialSourceSummary={initialSourceSummary} initialFailureSummary={initialFailureSummary} />);

    expect(screen.getByText("重启服务")).toBeInTheDocument();
    // The executor's id is nobody's concern on the row.
    expect(screen.queryByText(/worker-1/)).not.toBeInTheDocument();
    await actor.click(screen.getByRole("button", { name: "刷新" }));

    expect(await screen.findByRole("alert")).toHaveTextContent("任务中心刷新失败");
    expect(screen.getByText("重启服务")).toBeInTheDocument();
    await waitFor(() => expect(screen.getByRole("button", { name: "刷新" })).toBeEnabled());
  });

  it("refreshes with status and task type filters", async () => {
    const actor = userEvent.setup();
    vi.mocked(api.get).mockResolvedValue({
      tasks: [{
        ...initialTasks[0]!,
        id: "job:alert_failed",
        source: "job",
        sourceId: "alert_failed",
        title: "告警规则评估失败",
        status: "failed",
        taskType: "alert.evaluate",
      }],
      sourceSummary: [{ source: "job", total: 1, attention: 1, failed: 1, running: 0, pending: 0 }],
      failureSummary: [{ reason: "通知发送失败", total: 1, sources: ["job"], latestTaskId: "job:alert_failed", latestTitle: "告警规则评估失败", latestAt: "2026-01-01T00:00:00.000Z" }],
    });

    render(<OperationTaskListClient initialTasks={[{
      ...initialTasks[0]!,
      id: "job:alert_seed",
      source: "job",
      sourceId: "alert_seed",
      title: "告警规则评估",
      status: "completed",
      taskType: "alert.evaluate",
    }]} initialSourceSummary={[{ source: "job", total: 1, attention: 0, failed: 0, running: 0, pending: 0 }]} initialFailureSummary={[]} />);

    await actor.selectOptions(screen.getByLabelText("状态筛选"), "failed");
    await actor.selectOptions(screen.getByLabelText("任务类型"), "alert.evaluate");
    await actor.selectOptions(screen.getByLabelText("排序偏好"), "attention");
    await actor.click(screen.getByRole("button", { name: "刷新" }));

    expect(api.get).toHaveBeenCalledWith(
      "/api/operation-tasks?status=failed&taskType=alert.evaluate&sort=attention",
      expect.objectContaining({ signal: expect.any(AbortSignal) }),
    );
    expect(await screen.findByText("告警规则评估失败")).toBeInTheDocument();
    expect(screen.getByLabelText("来源聚合")).toHaveTextContent("后台");
    expect(screen.getByLabelText("来源聚合")).toHaveTextContent("失败 1");
    expect(screen.getByLabelText("失败原因聚合")).toHaveTextContent("通知发送失败");
    expect(screen.getByLabelText("失败原因聚合")).toHaveTextContent("最新：告警规则评估失败");
  });

  it("[B4] says what filed a command after its requester, finds it by its token and filters by source in the address", async () => {
    const actor = userEvent.setup();
    const agentTask: OperationTask = { ...initialTasks[0]!, status: "completed", origin: "API", apiToken: { name: "r7 夜间代理", hint: "whr_Rh0o…cPEM14" } };
    vi.mocked(api.get).mockResolvedValue({ tasks: [agentTask], sourceSummary: [], failureSummary: [] });
    render(<OperationTaskListClient initialTasks={[agentTask, { ...initialTasks[0]!, id: "command:cmd_2", sourceId: "cmd_2", title: "手动巡检", origin: "USER_UI" }]} />);

    expect(screen.getByText(/alice · 经令牌 r7 夜间代理$/)).toBeInTheDocument();
    // What a person typed on the page says only who they are.
    expect(screen.getAllByText(/ · alice$/)).toHaveLength(1);

    await actor.type(screen.getByLabelText("搜索任务"), "夜间代理");
    expect(screen.getByText("重启服务")).toBeInTheDocument();
    expect(screen.queryByText("手动巡检")).not.toBeInTheDocument();

    await actor.clear(screen.getByLabelText("搜索任务"));
    await actor.selectOptions(screen.getByLabelText("来源"), "api");
    await waitFor(() => expect(api.get).toHaveBeenLastCalledWith(
      "/api/operation-tasks?source=api",
      expect.objectContaining({ signal: expect.any(AbortSignal) }),
    ));
    expect(window.location.search).toContain("source=api");
    expect(screen.getByRole("option", { name: "定时任务" })).toBeInTheDocument();
  });

  it("keeps the other task types on offer after the list is narrowed to one", async () => {
    // The options were the types in the result on screen: after choosing one type, the list held only that
    // type and the select offered nothing else but "all".
    const actor = userEvent.setup();
    const job = (id: string, taskType: string): OperationTask => ({ ...initialTasks[0]!, id: `job:${id}`, source: "job", sourceId: id, title: id, status: "completed", taskType });
    vi.mocked(api.get).mockResolvedValue({ tasks: [job("backup_1", "backup.create")], sourceSummary: [], failureSummary: [] });

    render(<OperationTaskListClient initialTasks={[job("backup_1", "backup.create"), job("alert_1", "alert.evaluate")]} initialSourceSummary={[]} initialFailureSummary={[]} />);
    const types = () => Array.from((screen.getByLabelText("任务类型") as HTMLSelectElement).options).map((option) => option.value);
    expect(types()).toEqual(["all", "alert.evaluate", "backup.create"]);

    await actor.selectOptions(screen.getByLabelText("任务类型"), "backup.create");
    await waitFor(() => expect(screen.queryByText("alert_1")).not.toBeInTheDocument());
    expect(types()).toEqual(["all", "alert.evaluate", "backup.create"]);
  });

  it("drops a stale refresh when a newer filter request wins", async () => {
    const actor = userEvent.setup();
    let resolveStale: ((value: unknown) => void) | undefined;
    const staleResponse = new Promise((resolve) => {
      resolveStale = resolve;
    });
    vi.mocked(api.get)
      .mockImplementationOnce(() => staleResponse as Promise<never>)
      .mockResolvedValueOnce({
        tasks: [{
          ...initialTasks[0]!,
          id: "job:alert_failed",
          source: "job",
          sourceId: "alert_failed",
          title: "告警规则评估失败",
          status: "failed",
          taskType: "alert.evaluate",
        }],
        sourceSummary: [{ source: "job", total: 1, attention: 1, failed: 1, running: 0, pending: 0 }],
        failureSummary: [],
      });

    render(<OperationTaskListClient initialTasks={initialTasks} initialSourceSummary={initialSourceSummary} initialFailureSummary={[]} />);

    await actor.selectOptions(screen.getByLabelText("状态筛选"), "pending");
    await actor.selectOptions(screen.getByLabelText("状态筛选"), "failed");

    expect(await screen.findByText("告警规则评估失败")).toBeInTheDocument();
    resolveStale?.({
      tasks: [{ ...initialTasks[0]!, title: "陈旧刷新结果" }],
      sourceSummary: initialSourceSummary,
      failureSummary: [],
    });
    await waitFor(() => {
      expect(screen.queryByText("陈旧刷新结果")).not.toBeInTheDocument();
    });
    expect(screen.getByText("告警规则评估失败")).toBeInTheDocument();
  });

  it("keeps a taskType deep link on refresh and CSV export until the filter is cleared", async () => {
    window.history.replaceState({}, "", "/operation-tasks?taskType=alert.evaluate");
    const actor = userEvent.setup();
    const tasks = initialTasks.map(task => ({ ...task, taskType: "alert.evaluate" }));
    vi.mocked(api.get).mockResolvedValue({ tasks });
    render(<OperationTaskListClient initialTasks={tasks} initialSourceSummary={[]} initialFailureSummary={[]} />);

    const csv = screen.getByRole("link", { name: "导出当前结果 CSV" });
    expect(csv).toHaveAttribute("href", "/api/operation-tasks?taskType=alert.evaluate&format=csv");
    await actor.click(await screen.findByRole("button", { name: "刷新" }));
    expect(api.get).toHaveBeenLastCalledWith("/api/operation-tasks?taskType=alert.evaluate", expect.anything());
    await actor.selectOptions(screen.getByLabelText("任务类型"), "all");
    expect(csv).toHaveAttribute("href", "/api/operation-tasks?format=csv");
    expect(window.location.search).toBe("");
  });

  it("links CSV export to the current task filters", async () => {
    const actor = userEvent.setup();

    render(<OperationTaskListClient initialTasks={[{
      ...initialTasks[0]!,
      id: "job:alert_seed",
      source: "job",
      sourceId: "alert_seed",
      title: "告警规则评估",
      status: "completed",
      taskType: "alert.evaluate",
    }]} initialSourceSummary={[]} initialFailureSummary={[]} />);

    expect(screen.getByRole("link", { name: "导出当前结果 CSV" })).toHaveAttribute("href", "/api/operation-tasks?format=csv");
    await actor.selectOptions(screen.getByLabelText("状态筛选"), "failed");
    await actor.selectOptions(screen.getByLabelText("任务类型"), "alert.evaluate");
    await actor.selectOptions(screen.getByLabelText("排序偏好"), "attention");

    expect(screen.getByRole("link", { name: "导出当前结果 CSV" })).toHaveAttribute("href", "/api/operation-tasks?status=failed&taskType=alert.evaluate&sort=attention&format=csv");
    await actor.type(screen.getByLabelText("搜索任务"), "告警");
    expect(screen.getByRole("link", { name: "导出当前结果 CSV" })).toHaveAttribute(
      "href",
      "/api/operation-tasks?status=failed&taskType=alert.evaluate&sort=attention&q=%E5%91%8A%E8%AD%A6&format=csv",
    );
  });

  it("shows the output on the row and keeps the other command actions in its menu, cancelling last", async () => {
    const actor = userEvent.setup();
    const task: OperationTask = { ...initialTasks[0]!, commandRequestId: "cmd_1", rawStatus: "RUNNING", status: "running", canInspectCommand: true, canRerunCommand: true, canCancelCommand: true };
    render(<OperationTaskListClient initialTasks={[task]} canReadCommands canReadAudit canCreateCommands />);
    const actions = screen.getByRole("button", { name: "查看输出" }).closest("[data-row-actions]")!;
    expect(within(actions as HTMLElement).getAllByRole("button").map(button => button.textContent || button.getAttribute("aria-label")))
      .toEqual(["查看输出", "重启服务 的更多操作"]);
    await actor.click(screen.getByRole("button", { name: MORE_ACTIONS }));
    expect(screen.getAllByRole("menuitem").map(item => item.textContent)).toEqual(["证据链", "再次运行…", "查看来源", "中止命令"]);
    expect(screen.getByRole("menuitem", { name: "中止命令" })).toHaveAttribute("data-danger");
    expect(screen.getByRole("menu").querySelector("[role=separator]")).not.toBeNull();
  });

  it("says how a command went on its servers, the failed one first", () => {
    const at = (id: string, status: string, exitCode: number | null) => ({ id, label: id, status, exitCode, fallbackReason: null, outcomeUnknown: false, finishedAt: null });
    const task: OperationTask = {
      ...initialTasks[0]!, title: "uptime", status: "failed", rawStatus: "FAILED",
      targetEvidence: [at("r2-down", "FAILED", 255), at("web-1", "COMPLETED", 0), at("web-2", "COMPLETED", 0)],
      targetSummary: { total: 12, completed: 11, failed: 1, running: 0, waiting: 0, cancelled: 0 },
    };
    const { unmount } = render(<OperationTaskListClient initialTasks={[task]} />);
    expect(screen.getByText("12 台服务器：1 台失败、11 台成功")).toBeInTheDocument();
    expect(screen.getByText("r2-down").closest("li")).toHaveTextContent("r2-down失败退出码 255");
    expect(screen.getByText("另有 9 台")).toBeInTheDocument();
    unmount();
    // One server: the row's own badge says how it went.
    render(<OperationTaskListClient initialTasks={[{ ...task, targetEvidence: [at("web-1", "COMPLETED", 0)], targetSummary: { total: 1, completed: 1, failed: 0, running: 0, waiting: 0, cancelled: 0 } }]} />);
    expect(screen.getByText("web-1").closest("li")).toHaveTextContent(/^web-1$/);
  });

  it("asks before stopping a running command with an answer that cannot be mistaken", async () => {
    const actor = userEvent.setup();
    render(<OperationTaskListClient initialTasks={[{ ...initialTasks[0]!, commandRequestId: "cmd_1", rawStatus: "RUNNING", status: "running", canCancelCommand: true }]} canReadCommands />);
    await actor.click(await openRowMenuItem(actor, "中止命令"));
    const question = screen.getByRole("dialog", { name: "中止这条命令？" });
    expect(within(question).getAllByRole("button").map((button) => button.textContent).filter(Boolean)).toEqual(expect.arrayContaining(["返回", "中止命令"]));
    expect(within(question).queryByRole("button", { name: "取消" })).not.toBeInTheDocument();
  });

  it("takes a rejected command to the review comment before offering a rerun", async () => {
    const actor = userEvent.setup();
    const rejected: OperationTask = {
      ...initialTasks[0]!, rawStatus: "REJECTED", status: "rejected", canInspectCommand: true, canRerunCommand: true,
      targetEvidence: [{ id: "a", label: "Shanghai", status: "REJECTED", exitCode: null, fallbackReason: null, outcomeUnknown: false, finishedAt: null }],
    };
    render(<OperationTaskListClient initialTasks={[rejected]} initialSourceSummary={[]} initialFailureSummary={[]} canReadCommands canCreateCommands />);
    expect(screen.getByText("审批拒绝，未执行")).toBeInTheDocument();
    expect(screen.getByText("Shanghai")).toBeInTheDocument();
    expect(screen.queryByRole("button", { name: "查看输出" })).not.toBeInTheDocument();
    const review = screen.getByRole("link", { name: "查看意见" });
    expect(review).toHaveAttribute("href", "/requests?requestId=cmd_1#review-cmd_1");
    expect(review.compareDocumentPosition(await openRowMenuItem(actor, "再次运行…"))).toBe(Node.DOCUMENT_POSITION_FOLLOWING);
  });

  it("[U2-11] counts rejected requests apart from failures and filters them on their own", async () => {
    const actor = userEvent.setup();
    vi.mocked(api.get).mockResolvedValue({ tasks: [], counts: { all: 5, running: 0, awaitingApproval: 0, failed: 1, rejected: 2 } });
    render(<OperationTaskListClient initialTasks={[]} initialCounts={{ all: 5, running: 0, awaitingApproval: 0, failed: 1, rejected: 2 }} />);

    const pills = screen.getByRole("group", { name: "最近任务" });
    const pill = (label: string) => within(pills).getByRole("button", { name: new RegExp(`^${label}`) });
    expect(pill("失败")).toHaveTextContent(/^失败1$/);
    expect(pill("审批拒绝")).toHaveTextContent(/^审批拒绝2$/);
    await actor.click(pill("审批拒绝"));
    expect(pill("审批拒绝")).toHaveAttribute("aria-pressed", "true");
    expect(pill("失败")).toHaveAttribute("aria-pressed", "false");
    expect(screen.getByLabelText("状态筛选")).toHaveValue("rejected");
    await waitFor(() => expect(api.get).toHaveBeenCalledWith("/api/operation-tasks?status=rejected", expect.anything()));
  });

  it("supports status pills, command output inspection, cancellation, and gated rerun links", async () => {
    const actor = userEvent.setup();
    const pendingTask: OperationTask = {
      ...initialTasks[0]!,
      id: "command:cmd_1",
      sourceId: "cmd_1",
      commandRequestId: "cmd_1",
      rawStatus: "PENDING_APPROVAL",
      canInspectCommand: true,
      canCancelCommand: true,
      canRerunCommand: true,
      href: "/requests?requestId=cmd_1",
    };
    const hiddenTask: OperationTask = {
      ...initialTasks[0]!,
      id: "command:cmd_hidden",
      sourceId: "cmd_hidden",
      commandRequestId: "cmd_hidden",
      title: "他人命令",
      rawStatus: "COMPLETED",
      status: "completed",
      canInspectCommand: false,
      canCancelCommand: false,
      canRerunCommand: false,
      href: "/requests?requestId=cmd_hidden",
    };

    vi.mocked(api.get).mockImplementation(async (input) => {
      const url = String(input);
      if (url === "/api/commands/cmd_1") {
        return {
          command: {
            id: "cmd_1",
            title: "重启服务",
            command: "systemctl restart nginx",
            commandHidden: false,
            status: "COMPLETED",
            riskLevel: "high",
            origin: "MANUAL",
            targets: [
              {
                id: "t1",
                serverId: "s1",
                status: "COMPLETED",
                exitCode: 0,
                stdout: "nginx restarted cleanly",
                stderr: null,
                server: { id: "s1", name: "web-01" },
              },
            ],
          },
        };
      }
      return { tasks: [pendingTask], sourceSummary: initialSourceSummary, failureSummary: [] };
    });

    render(
      <OperationTaskListClient
        initialTasks={[pendingTask, hiddenTask]}
        initialSourceSummary={initialSourceSummary}
        initialFailureSummary={[]}
        canCreateCommands
        canReadCommands
      />,
    );

    // Rerun link is shown ONLY for readable commands (cmd_1), never for hiddenTask, which offers only its source.
    expect(screen.getAllByRole("button", { name: MORE_ACTIONS })).toHaveLength(1);
    expect(screen.getByRole("link", { name: "查看来源" })).toHaveAttribute("href", "/requests?requestId=cmd_hidden");
    expect(await openRowMenuItem(actor, "再次运行…")).toHaveAttribute("href", "/commands?fromRequestId=cmd_1");
    await actor.keyboard("{Escape}");

    // Inspect output fetches GET /api/commands/cmd_1 and displays masked stdout.
    await actor.click(screen.getByRole("button", { name: "查看输出" }));
    expect(await screen.findByText("nginx restarted cleanly")).toBeInTheDocument();
    expect(screen.getByText("systemctl restart nginx")).toBeInTheDocument();
    await actor.click(screen.getByRole("button", { name: "关闭" }));

    // Clicking Awaiting approval pill fetches status=pending&awaitingApproval=1.
    await actor.click(screen.getByRole("button", { name: /待审批/ }));
    await waitFor(() => {
      expect(api.get).toHaveBeenCalledWith(
        "/api/operation-tasks?status=pending&awaitingApproval=1",
        expect.objectContaining({ signal: expect.any(AbortSignal) }),
      );
    });

    // A request that waits is withdrawn; the two buttons of the question do not read alike.
    await actor.click(await openRowMenuItem(actor, "撤回申请"));
    const question = screen.getByRole("dialog", { name: "撤回这条申请？" });
    expect(within(question).getByRole("button", { name: "返回" })).toBeInTheDocument();
    // A refusal stays in the dialog that asked, also when the list is read again meanwhile.
    vi.mocked(api.patch).mockRejectedValueOnce(new Error("命令已经结束"));
    await actor.click(within(question).getByRole("button", { name: "撤回申请" }));
    expect(await within(question).findByText("命令已经结束")).toBeInTheDocument();
    await actor.click(within(question).getByRole("button", { name: "撤回申请" }));
    await waitFor(() => {
      expect(api.patch).toHaveBeenLastCalledWith("/api/commands", { action: "cancel", commandRequestId: "cmd_1" });
      expect(screen.queryByRole("dialog", { name: "撤回这条申请？" })).not.toBeInTheDocument();
    });
  });

  it("renders folded periodic job metadata without linking to a missing source page", async () => {
    render(<OperationTaskListClient initialTasks={[{
      id: "job:alert_new",
      source: "job",
      sourceId: "alert_new",
      title: "告警规则评估",
      status: "completed",
      createdAt: "2026-01-04T00:00:00.000Z",
      updatedAt: "2026-01-04T00:00:00.000Z",
      taskType: "alert.evaluate",
      foldedCount: 18,
    }]} />);

    expect(screen.getByText("后台")).toBeInTheDocument();
    // The job type is said in the page's language, not as its code.
    expect(screen.getAllByText("告警评估").length).toBeGreaterThanOrEqual(1);
    expect(screen.queryByText("alert.evaluate")).not.toBeInTheDocument();
    expect(screen.getByText("已折叠 18 次周期完成记录")).toBeInTheDocument();
    expect(screen.queryByRole("link", { name: "查看来源" })).not.toBeInTheDocument();
  });

  it("renders long task histories in bounded pages instead of mounting every row", async () => {
    const actor = userEvent.setup();
    const tasks = Array.from({ length: 25 }, (_, index): OperationTask => ({
      ...initialTasks[0]!,
      id: `command:cmd_${index + 1}`,
      sourceId: `cmd_${index + 1}`,
      title: `任务 ${index + 1}`,
    }));

    render(<OperationTaskListClient initialTasks={tasks} />);

    expect(screen.getByText("任务 1")).toBeInTheDocument();
    expect(screen.queryByText("任务 21")).not.toBeInTheDocument();
    expect(screen.getByText("显示 1–20，共 25 条")).toBeInTheDocument();

    await actor.click(screen.getByRole("button", { name: "下一页" }));

    expect(screen.queryByText("任务 1")).not.toBeInTheDocument();
    expect(screen.getByText("任务 21")).toBeInTheDocument();
    expect(screen.getByText("显示 21–25，共 25 条")).toBeInTheDocument();
  });
});
