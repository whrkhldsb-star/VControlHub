import { screen, waitFor, within } from "@testing-library/react";
import { renderWithI18n as render } from "@/lib/i18n/__tests__/test-helpers";
import userEvent from "@testing-library/user-event";
import { beforeEach, describe, expect, it, vi } from "vitest";
import { expectTouchTarget } from "@/test/ui-assertions";

import { ScheduledTaskListClient } from "../scheduled-task-list-client";
import { api } from "@/lib/http/api-client";
import { ApiError } from "@/lib/http/api-client-error";
import { posixTemplateCommand } from "@/lib/command/template-command";
import type { ScheduledTaskListRow } from "@/lib/scheduled-task/task-list";
import { isTouchTarget } from "@/test/ui-assertions";
import { MORE_ACTIONS, openRowMenuItem } from "@/test/row-actions";

vi.mock("@/lib/http/api-client", () => ({ api: { get: vi.fn(), post: vi.fn(), patch: vi.fn(), delete: vi.fn() } }));
// The form's unsaved-changes guard intercepts navigation through the router (the page's filters keep the rest).
vi.mock("next/navigation", async (importOriginal) => ({
  ...(await importOriginal<typeof import("next/navigation")>()),
  useRouter: () => ({ push: vi.fn(), replace: vi.fn() }),
}));

const servers = [{ id: "srv_1", name: "主节点", enabled: true }];
// A row as the page and GET /api/scheduled-tasks both return it.
const task: ScheduledTaskListRow = {
  id: "task_1",
  name: "清理日志",
  cronExpression: "0 2 * * *",
  cronDescription: "每天 2:00",
  scheduleType: "CRON",
  runAt: null,
  canReadBody: true,
  command: "journalctl --vacuum-time=7d",
  reason: "释放磁盘",
  plan: null,
  verificationCommand: null,
  rollbackCommand: null,
  approvalRequired: true,
  riskLevel: "medium",
  riskReasons: ["medium.unrecognized_command"],
  source: "MANUAL",
  templateId: null,
  status: "ACTIVE",
  serverIds: ["srv_1"],
  targets: [{ id: "srv_1", name: "北京机房", host: "192.0.2.4", port: 2222 }],
  lastRunAt: null,
  nextRunAt: "2026-01-02T02:00:00Z",
  lastResult: "执行失败：disk full",
  latestFailure: null,
  runCount: 1,
  recentRuns: [],
  createdAt: "2026-01-01T00:00:00Z",
  creator: { username: "admin", displayName: null },
};
// Unattended and not to be undone: the one kind of run that asks first.
const risky: ScheduledTaskListRow = { ...task, approvalRequired: false, command: "rm -rf /var/log/archive", riskLevel: "high", riskReasons: ["high.recursive_deletion"] };

describe("ScheduledTaskListClient", () => {
  beforeEach(() => {
    window.history.replaceState({}, "", "/scheduled-tasks");
    vi.clearAllMocks();
    vi.restoreAllMocks();
  });

  it("follows a run until it has ended", async () => {
    vi.useFakeTimers({ shouldAdvanceTime: true });
    const run = (status: string) => ({ ...task, recentRuns: [{ commandRequestId: "cmd_1", status, dispatchedAt: "2026-10-01T00:00:00.000Z" }] }) as never;
    vi.mocked(api.get).mockResolvedValueOnce({ tasks: [run("RUNNING")] }).mockResolvedValueOnce({ tasks: [run("COMPLETED")] });
    render(<ScheduledTaskListClient tasks={[run("RUNNING")]} servers={servers} canCreate canManage />);
    await vi.waitFor(() => expect(api.get).toHaveBeenCalledTimes(1), { timeout: 60_000, interval: 1_000 });
    await vi.waitFor(() => expect(api.get).toHaveBeenCalledTimes(2), { timeout: 60_000, interval: 1_000 });
    await vi.advanceTimersByTimeAsync(60_000);
    expect(api.get).toHaveBeenCalledTimes(2);
  });

  it("creates scheduled tasks through the API instead of only closing the form", async () => {
    const actor = userEvent.setup();
    vi.mocked(api.post).mockResolvedValueOnce({ task: { id: "task_1" } });
    vi.mocked(api.get).mockResolvedValueOnce({ tasks: [] });

    render(<ScheduledTaskListClient tasks={[]} servers={servers} canCreate canManage />);

    await actor.click(screen.getByRole("button", { name: "创建定时任务" }));
    expect(screen.getByLabelText("执行原因（可选）")).toHaveValue("");
    await actor.type(screen.getByRole("textbox", { name: "任务名称" }), "清理日志");
    await actor.clear(screen.getByRole("textbox", { name: "Cron 表达式" }));
    await actor.type(screen.getByRole("textbox", { name: "Cron 表达式" }), "0 2 * * *");
    expect(screen.getByText("预览：每天 2:00 执行")).toBeInTheDocument();
    await actor.type(screen.getByRole("textbox", { name: "命令内容" }), "journalctl --vacuum-time=7d");
    await actor.click(screen.getByRole("checkbox", { name: "主节点" }));
    expect(screen.getByRole("group", { name: "目标服务器" })).toBeInTheDocument();
    await actor.click(screen.getByRole("button", { name: "创建任务" }));

    await waitFor(() => expect(api.post).toHaveBeenCalledWith("/api/scheduled-tasks", {
      name: "清理日志",
      scheduleType: "CRON",
      cronExpression: "0 2 * * *",
      command: "journalctl --vacuum-time=7d",
      reason: "",
      approvalRequired: true,
      serverIds: ["srv_1"],
    }));
  });

  it("[F-15] starts a new task unattended for an account that may run commands unreviewed", async () => {
    const actor = userEvent.setup();
    vi.mocked(api.post).mockResolvedValueOnce({ task: { id: "task_2" } });
    vi.mocked(api.get).mockResolvedValueOnce({ tasks: [] });
    render(<ScheduledTaskListClient tasks={[]} servers={servers} canCreate canManage canApprove />);
    await actor.click(screen.getByRole("button", { name: "创建定时任务" }));
    const approval = screen.getByRole("checkbox", { name: "每次运行前需要审批" });
    expect(approval).not.toBeChecked();
    expect(approval).toHaveAccessibleDescription("到点直接运行，不经审批。");
    await actor.type(screen.getByRole("textbox", { name: "任务名称" }), "看负载");
    await actor.type(screen.getByRole("textbox", { name: "命令内容" }), "uptime");
    await actor.click(screen.getByRole("checkbox", { name: "主节点" }));
    await actor.click(screen.getByRole("button", { name: "创建任务" }));
    await waitFor(() => expect(api.post).toHaveBeenCalledWith("/api/scheduled-tasks", expect.objectContaining({ name: "看负载", approvalRequired: false })));
  });

  it("[R4-9] asks once before a severe command is left to run on its own, and saves it only then", async () => {
    const actor = userEvent.setup();
    vi.mocked(api.post).mockRejectedValueOnce(new ApiError(409, { code: "CONFLICT", message: "请先确认",
      details: { requiresConfirmation: true, riskLevel: "critical", riskReasons: ["critical.recursive_deletion"] } }));
    render(<ScheduledTaskListClient tasks={[]} servers={servers} canCreate canManage canApprove />);
    await actor.click(screen.getByRole("button", { name: "创建定时任务" }));
    await actor.type(screen.getByRole("textbox", { name: "任务名称" }), "清空目录");
    await actor.type(screen.getByRole("textbox", { name: "命令内容" }), "rm -rf /srv/data/*");
    await actor.click(screen.getByRole("checkbox", { name: "主节点" }));
    await actor.click(screen.getByRole("button", { name: "创建任务" }));
    const dialog = await screen.findByRole("dialog", { name: "让“清空目录”自动运行？" });
    expect(dialog).toHaveTextContent("这是一条严重风险命令：到点会直接在 1 台服务器上执行，不再询问");
    expect(dialog).toHaveTextContent("请取消并勾选“每次运行前需要审批”");
    expect(dialog).toHaveTextContent("rm -rf /srv/data/*");
    expect(dialog).toHaveTextContent("主节点");
    // Said in the question, not as a failure of the form.
    expect(screen.queryByText("请先确认")).not.toBeInTheDocument();

    // Dismissed, nothing is saved and the form is as it was.
    await actor.click(within(dialog).getByRole("button", { name: "取消" }));
    expect(screen.getByRole("textbox", { name: "命令内容" })).toHaveValue("rm -rf /srv/data/*");
    expect(api.post).toHaveBeenCalledTimes(1);

    vi.mocked(api.post).mockRejectedValueOnce(new ApiError(409, { code: "CONFLICT", message: "请先确认", details: { requiresConfirmation: true, riskLevel: "high", riskReasons: [] } }));
    vi.mocked(api.post).mockResolvedValueOnce({ task: { id: "task_3" } });
    vi.mocked(api.get).mockResolvedValueOnce({ tasks: [] });
    await actor.click(screen.getByRole("button", { name: "创建任务" }));
    await actor.click(within(await screen.findByRole("dialog")).getByRole("button", { name: "保存并自动运行" }));
    await waitFor(() => expect(api.post).toHaveBeenLastCalledWith("/api/scheduled-tasks", expect.objectContaining({ command: "rm -rf /srv/data/*", approvalRequired: false, acknowledgeRisk: true })));
    await waitFor(() => expect(screen.queryByRole("textbox", { name: "命令内容" })).not.toBeInTheDocument());
  });

  it("[F-15] keeps approval on for an account that may not run commands unreviewed, and says why", async () => {
    const actor = userEvent.setup();
    render(<ScheduledTaskListClient tasks={[]} servers={servers} canCreate canManage />);
    await actor.click(screen.getByRole("button", { name: "创建定时任务" }));
    const approval = screen.getByRole("checkbox", { name: "每次运行前需要审批" });
    expect(approval).toBeChecked();
    expect(approval).toBeDisabled();
    expect(approval).toHaveAccessibleDescription(/每次运行都会先提交到审批中心，有人批准后才执行。.*关闭逐次审批需要命令审批和执行两项权限/);
  });

  it.each([false, true])("keeps the saved template snapshot on rename, detach=%s", async (detach) => {
    const actor = userEvent.setup();
    const template = { id: "tmpl", name: "Cleanup", description: null, command: "echo {{days}}", rollbackCommand: "echo undo", variables: ["days"], tags: [] };
    vi.mocked(api.get).mockResolvedValueOnce({ tasks: [] });
    render(<ScheduledTaskListClient tasks={[{ ...task, templateId: template.id }]} templates={[template]} servers={servers} canCreate canManage />);
    await actor.click(await openRowMenuItem(actor, "编辑"));
    expect(screen.getByLabelText("命令内容")).toHaveValue(task.command);
    expect(screen.queryByLabelText("{{days}}")).toBeNull();
    if (detach) await actor.selectOptions(screen.getByLabelText("命令模板"), "");
    await actor.type(screen.getByLabelText("任务名称"), "2");
    await actor.click(screen.getByRole("button", { name: "保存修改" }));
    await waitFor(() => expect(api.patch).toHaveBeenCalledWith("/api/scheduled-tasks", {
      id: task.id, name: task.name + "2", ...(detach ? { templateId: null } : {}),
    }));
  });

  // A task could not be changed once created: fixing a command meant deleting it and making it again.
  it("opens a task in the form with its values and saves the changes to it", async () => {
    const actor = userEvent.setup();
    vi.mocked(api.patch).mockResolvedValueOnce({ task: { id: "task_1" } });
    vi.mocked(api.get).mockResolvedValueOnce({ tasks: [] });

    render(<ScheduledTaskListClient tasks={[task]} servers={servers} canCreate canManage />);

    await actor.click(await openRowMenuItem(actor, "编辑"));
    expect(screen.getByRole("heading", { name: "编辑定时任务：清理日志" })).toBeInTheDocument();
    expect(screen.getByRole("textbox", { name: "任务名称" })).toHaveValue("清理日志");
    expect(screen.getByLabelText("执行原因（可选）")).toHaveValue("释放磁盘");
    expect(screen.getByRole("textbox", { name: "Cron 表达式" })).toHaveValue("0 2 * * *");
    expect(screen.getByRole("textbox", { name: "命令内容" })).toHaveValue("journalctl --vacuum-time=7d");
    expect(screen.getByRole("checkbox", { name: "主节点" })).toBeChecked();
    // While the form holds one task, another cannot be opened in it: the item is disabled and says why.
    const edit = await openRowMenuItem(actor, /^编辑/);
    expect(edit).toHaveAttribute("aria-disabled", "true");
    expect(edit).toHaveTextContent("先保存或取消上方正在填写的表单");
    await actor.keyboard("{Escape}");

    await actor.clear(screen.getByRole("textbox", { name: "命令内容" }));
    await actor.type(screen.getByRole("textbox", { name: "命令内容" }), "journalctl --vacuum-time=3d");
    await actor.click(screen.getByRole("button", { name: "保存修改" }));

    // Only the command changed, so only the command is sent.
    await waitFor(() => expect(api.patch).toHaveBeenCalledWith("/api/scheduled-tasks", {
      id: "task_1",
      command: "journalctl --vacuum-time=3d",
    }));
    expect(await screen.findByText("已保存对“清理日志”的修改")).toBeInTheDocument();
  });

  // The server refused it after the fact: only an approver may change what an unattended task runs, or where.
  it("keeps an unattended task's command and servers fixed for someone who is not an approver", async () => {
    const actor = userEvent.setup();
    const unattended = { ...task, approvalRequired: false, serverIds: ["srv_1", "srv_off"] };
    render(
      <ScheduledTaskListClient tasks={[unattended]} servers={[...servers, { id: "srv_off", name: "旧节点", enabled: false }]} canCreate canManage />,
    );

    await actor.click(await openRowMenuItem(actor, "编辑"));
    expect(screen.getByRole("textbox", { name: "命令内容" })).toHaveAttribute("readonly");
    expect(screen.getByRole("checkbox", { name: "主节点" })).toBeDisabled();
    expect(screen.getByText("这个任务无需逐次审批：只有命令审批人可以修改它的命令和目标服务器")).toBeInTheDocument();
    // A server disabled since is still a target: listed, marked.
    expect(screen.getByRole("checkbox", { name: "旧节点 已停用" })).toBeChecked();
    // Approval may be switched back on by anyone.
    expect(screen.getByRole("checkbox", { name: "每次运行前需要审批" })).toBeEnabled();
    expect(screen.getByRole("textbox", { name: "任务名称" })).toBeEnabled();
  });

  it("closes an edit that changed nothing without sending it", async () => {
    const actor = userEvent.setup();
    render(<ScheduledTaskListClient tasks={[task]} servers={servers} canCreate canManage />);

    await actor.click(await openRowMenuItem(actor, "编辑"));
    await actor.click(screen.getByRole("button", { name: "保存修改" }));

    expect(await screen.findByText("没有需要保存的修改")).toBeInTheDocument();
    expect(api.patch).not.toHaveBeenCalled();
    await waitFor(() => expect(screen.queryByRole("button", { name: "保存修改" })).not.toBeInTheDocument());
  });

  it("explains why creation is unavailable when no VPS is enabled", async () => {
    const actor = userEvent.setup();

    render(<ScheduledTaskListClient tasks={[]} servers={[]} canCreate canManage />);

    await actor.click(screen.getByRole("button", { name: "创建定时任务" }));

    expect(screen.getByText(/当前没有已启用的服务器/)).toBeInTheDocument();
    expect(screen.getByRole("button", { name: "创建任务" })).toBeDisabled();
    expect(api.post).not.toHaveBeenCalled();
  });

  it("[U5-16] tells an account that cannot create tasks what will appear here instead of inviting it to create one", () => {
    const { unmount } = render(<ScheduledTaskListClient tasks={[]} servers={[]} canCreate={false} canManage={false} />);
    expect(screen.getByText("当前账号只能查看定时任务。有创建权限的同事建立定时任务后，任务和每次运行的记录会出现在这里。")).toBeInTheDocument();
    expect(screen.queryByText(/可创建定时清理/)).not.toBeInTheDocument();
    expect(screen.queryByRole("button", { name: "创建定时任务" })).not.toBeInTheDocument();
    unmount();

    render(<ScheduledTaskListClient tasks={[]} servers={servers} canCreate canManage />);
    expect(screen.getByText(/可创建定时清理/)).toBeInTheDocument();
  });

  it("filters scheduled tasks by visible execution log text", async () => {
    const actor = userEvent.setup();

    render(<ScheduledTaskListClient tasks={[task]} servers={servers} canCreate canManage />);

    expect(screen.getByText("最近执行日志")).toBeInTheDocument();
    expect(screen.getByText("执行失败：disk full")).toBeInTheDocument();
    await actor.type(screen.getByRole("searchbox", { name: "搜索定时任务 / 执行日志" }), "disk full");
    expect(screen.getByText("清理日志")).toBeInTheDocument();
    await actor.clear(screen.getByRole("searchbox", { name: "搜索定时任务 / 执行日志" }));
    await actor.type(screen.getByRole("searchbox", { name: "搜索定时任务 / 执行日志" }), "no match");
    expect(screen.getByText("没有匹配“no match”的定时任务或执行日志")).toBeInTheDocument();
  });

  it("[F-15] files a run of a task that asks for approval at once, and leads from the toast to its request", async () => {
    const actor = userEvent.setup();
    vi.mocked(api.patch).mockResolvedValueOnce({ task: { id: "task_1" }, run: { commandRequestId: "cmd_9", awaitsApproval: true } });
    vi.mocked(api.get).mockResolvedValueOnce({ tasks: [task] });

    render(<ScheduledTaskListClient tasks={[task]} servers={servers} canCreate canManage />);
    await actor.click(screen.getByRole("button", { name: "立即运行" }));
    // The run waits for its approver: asking here too would ask twice.
    expect(screen.queryByRole("dialog")).not.toBeInTheDocument();
    await waitFor(() => expect(api.patch).toHaveBeenCalledWith("/api/scheduled-tasks", { retryId: "task_1", idempotencyKey: expect.stringMatching(/^scheduled-task-ui:/) }));
    await waitFor(() => expect(api.get).toHaveBeenCalledWith("/api/scheduled-tasks"));
    const said = await screen.findByRole("status");
    expect(said).toHaveTextContent("“清理日志”的这次运行已提交，审批通过后执行");
    expect(within(said).getByRole("link", { name: "打开命令请求" })).toHaveAttribute("href", "/requests?requestId=cmd_9");
  });

  it("explains a hidden command and disables direct execution without claiming the log is empty", () => {
    render(<ScheduledTaskListClient tasks={[{ ...task, canReadBody: false, command: "", lastResult: null, approvalRequired: false }]} servers={servers} canCreate canManage />);
    const button = screen.getByRole("button", { name: "立即运行" });
    expect(button).toBeDisabled();
    expect(button).toHaveAccessibleDescription("仅任务创建者和审批人可查看命令和执行日志。");
    expect(screen.queryByText("暂无执行记录")).not.toBeInTheDocument();
    expect(document.querySelector("article summary")).toBeNull();
  });

  it("links the latest error and exit code directly to the failed run", () => {
    const latestFailure = { commandRequestId: "cmd", serverName: "北京", exitCode: 1, stderr: "disk full" };
    render(<ScheduledTaskListClient tasks={[{ ...task, latestFailure }]} servers={servers} canCreate canManage />);
    expect(screen.getByText(/北京 执行失败，退出码 1/)).toHaveTextContent("disk full");
    expect(screen.getByRole("button", { name: "查看本次输出" })).toHaveAttribute("data-command-output", "cmd");
  });

  it("[F-15] runs an ordinary unattended task at once and leads from the toast to its output", async () => {
    const actor = userEvent.setup();
    vi.mocked(api.patch).mockResolvedValueOnce({ task: { id: "task_1" }, run: { commandRequestId: "cmd_7", awaitsApproval: false } });
    vi.mocked(api.get).mockResolvedValueOnce({ tasks: [] });
    render(<ScheduledTaskListClient tasks={[{ ...task, approvalRequired: false }]} servers={servers} canCreate canManage />);
    await actor.click(screen.getByRole("button", { name: "立即运行" }));
    expect(screen.queryByRole("dialog")).not.toBeInTheDocument();
    const said = await screen.findByRole("status");
    expect(said).toHaveTextContent("“清理日志”已在 1 台服务器上开始运行");
    expect(within(said).getByRole("link", { name: "查看输出" })).toHaveAttribute("href", "/requests?requestId=cmd_7");
  });

  it("[F-15] says the run waits when the approval policy held it, and why a run that did not ask was refused", async () => {
    const actor = userEvent.setup();
    vi.mocked(api.patch)
      .mockResolvedValueOnce({ task: { id: "task_1" }, run: { commandRequestId: "cmd_8", awaitsApproval: true } })
      .mockRejectedValueOnce(new Error("目标服务器已停用"));
    vi.mocked(api.get).mockResolvedValue({ tasks: [{ ...task, approvalRequired: false }] });
    render(<ScheduledTaskListClient tasks={[{ ...task, approvalRequired: false }]} servers={servers} canCreate canManage />);
    await actor.click(screen.getByRole("button", { name: "立即运行" }));
    expect(await screen.findByText("“清理日志”的这次运行已提交，审批通过后执行")).toBeInTheDocument();
    await waitFor(() => expect(screen.getByRole("button", { name: "立即运行" })).toBeEnabled());
    await actor.click(screen.getByRole("button", { name: "立即运行" }));
    expect(await screen.findByText("目标服务器已停用")).toBeInTheDocument();
  });

  it("reports a row action that failed where it is seen, not at the top of the list", async () => {
    const actor = userEvent.setup();
    vi.mocked(api.patch).mockRejectedValueOnce(new Error("重试无需逐次审批的任务需要命令执行权限"));
    const { container } = render(<ScheduledTaskListClient tasks={[risky]} servers={servers} canCreate canManage />);
    await actor.click(screen.getByRole("button", { name: "立即运行" }));
    // Running a command on servers is confirmed first: nothing is sent until then.
    expect(api.patch).not.toHaveBeenCalled();
    const dialog = await screen.findByRole("dialog", { name: /立即运行“清理日志”/ });
    await actor.click(within(dialog).getByRole("button", { name: "立即运行" }));
    // The refusal stays in the dialog that asked, which is still open to try the same confirmation again.
    expect(await within(dialog).findByText("重试无需逐次审批的任务需要命令执行权限")).toBeInTheDocument();
    expect(container.firstElementChild?.contains(dialog)).toBe(false);
    await actor.click(within(dialog).getByRole("button", { name: "取消" }));

    vi.mocked(api.patch).mockRejectedValueOnce(new Error(""));
    await actor.click(await openRowMenuItem(actor, "暂停"));
    expect(await screen.findByText("切换定时任务状态失败")).toBeInTheDocument();
    expect(api.patch).toHaveBeenLastCalledWith("/api/scheduled-tasks", { id: risky.id, status: "PAUSED" });
  });

  it("runs a confirmation once: pressing again repeats its operation, a new confirmation brings a new one", async () => {
    const actor = userEvent.setup();
    vi.mocked(api.patch).mockRejectedValueOnce(new Error("网络中断")).mockResolvedValue({ task: { id: "task_1" } });
    vi.mocked(api.get).mockResolvedValue({ tasks: [risky] });
    render(<ScheduledTaskListClient tasks={[risky]} servers={servers} canCreate canManage />);
    const confirm = async () => {
      const dialog = await screen.findByRole("dialog", { name: /立即运行“清理日志”/ });
      await actor.click(within(dialog).getByRole("button", { name: "立即运行" }));
      return dialog;
    };

    await actor.click(screen.getByRole("button", { name: "立即运行" }));
    const dialog = await confirm();
    expect(await within(dialog).findByText("网络中断")).toBeInTheDocument();
    await actor.click(within(dialog).getByRole("button", { name: "立即运行" }));
    await waitFor(() => expect(screen.queryByRole("dialog")).not.toBeInTheDocument());
    const sent = vi.mocked(api.patch).mock.calls.map(([, body]) => body as { retryId: string; idempotencyKey: string });
    expect(sent).toHaveLength(2);
    expect(sent[1]).toEqual(sent[0]);

    await actor.click(screen.getByRole("button", { name: "立即运行" }));
    await confirm();
    await waitFor(() => expect(api.patch).toHaveBeenCalledTimes(3));
    const [, , third] = vi.mocked(api.patch).mock.calls.map(([, body]) => body as { idempotencyKey: string });
    expect(third!.idempotencyKey).not.toBe(sent[0]!.idempotencyKey);
  });

  it("asks for a target when none is ticked, instead of saying that no server is enabled", async () => {
    const actor = userEvent.setup();
    render(<ScheduledTaskListClient tasks={[]} servers={servers} canCreate canManage />);
    await actor.click(screen.getByRole("button", { name: "创建定时任务" }));
    await actor.type(screen.getByRole("textbox", { name: "任务名称" }), "清理日志");
    await actor.type(screen.getByRole("textbox", { name: "命令内容" }), "df -h");
    await actor.click(screen.getByRole("button", { name: "创建任务" }));
    expect(await screen.findByRole("alert")).toHaveTextContent("请至少选择一台目标服务器");
    expect(screen.queryByText(/当前没有已启用的服务器/)).not.toBeInTheDocument();
    expect(api.post).not.toHaveBeenCalled();
  });

  it("shows an error and keeps the create form open when scheduled task creation fails", async () => {
    const actor = userEvent.setup();
    vi.mocked(api.post).mockRejectedValueOnce(new Error("Cron 表达式无效"));

    render(<ScheduledTaskListClient tasks={[]} servers={servers} canCreate canManage />);

    await actor.click(screen.getByRole("button", { name: "创建定时任务" }));
    await actor.type(screen.getByRole("textbox", { name: "任务名称" }), "清理日志");
    await actor.type(screen.getByRole("textbox", { name: "命令内容" }), "df -h");
    await actor.click(screen.getByRole("checkbox", { name: "主节点" }));
    await actor.click(screen.getByRole("button", { name: "创建任务" }));

    expect(await screen.findByRole("alert")).toHaveTextContent("Cron 表达式无效");
    expect(screen.getByRole("button", { name: "创建任务" })).toBeInTheDocument();
  });

  it("uses an in-app confirmation dialog before deleting a scheduled task", async () => {
    const actor = userEvent.setup();
    const confirmSpy = vi.spyOn(window, "confirm");
    vi.mocked(api.get).mockResolvedValue({ tasks: [task] });

    render(<ScheduledTaskListClient tasks={[task]} servers={servers} canCreate canManage />);
    await actor.click(await openRowMenuItem(actor, "删除"));

    const dialog = await screen.findByRole("dialog", { name: "确认删除定时任务" });
    expect(confirmSpy).not.toHaveBeenCalled();
    expect(within(dialog).getByText(/即将删除定时任务“清理日志”/)).toBeInTheDocument();
    expect(api.delete).not.toHaveBeenCalled();

    await actor.click(within(dialog).getByRole("button", { name: "取消" }));
    expect(screen.queryByRole("dialog", { name: "确认删除定时任务" })).not.toBeInTheDocument();
    expect(screen.getByText("清理日志")).toBeInTheDocument();
  });

  it("keeps a scheduled task visible and shows an error when deletion fails", async () => {
    const actor = userEvent.setup();
    vi.mocked(api.delete).mockRejectedValueOnce(new Error("删除任务失败：权限不足"));

    render(<ScheduledTaskListClient tasks={[task]} servers={servers} canCreate canManage />);
    await actor.click(await openRowMenuItem(actor, "删除"));
    const dialog = await screen.findByRole("dialog", { name: "确认删除定时任务" });
    await actor.click(within(dialog).getByRole("button", { name: "确认删除" }));

    await waitFor(() => expect(api.delete).toHaveBeenCalledWith("/api/scheduled-tasks?id=task_1"));
    // In the dialog, which stays open to be tried again: it used to close first and leave the reason above the list.
    expect(await within(dialog).findByRole("alert")).toHaveTextContent("删除任务失败：权限不足");
    expect(screen.getByRole("dialog", { name: "确认删除定时任务" })).toBeInTheDocument();
    expect(screen.getAllByText("清理日志").length).toBeGreaterThan(0);

    // Asked again, the dialog starts without the last refusal.
    await actor.click(within(dialog).getByRole("button", { name: "取消" }));
    await actor.click(await openRowMenuItem(actor, "删除"));
    expect(within(await screen.findByRole("dialog", { name: "确认删除定时任务" })).queryByRole("alert")).not.toBeInTheDocument();
  });

  describe("touch targets (TR-022 R17 mobile)", () => {
    function mockHeightsBySelector(measurements: Record<string, number>) {
      // jsdom reports getBoundingClientRect as 0x0. Control heights come from
      // design tokens (--control-height is 44px on touch screens), so report the
      // requested height for elements that are touch targets by construction.
      const height = Math.max(...Object.values(measurements));
      const original = Element.prototype.getBoundingClientRect;
      Element.prototype.getBoundingClientRect = function () {
        if (isTouchTarget(this)) {
          return { x: 0, y: 0, top: 0, left: 0, right: height, bottom: height, width: height, height, toJSON: () => ({}) } as DOMRect;
        }
        return original.call(this);
      };
      return () => {
        Element.prototype.getBoundingClientRect = original;
      };
    }

    it("renders list row action buttons with at least 44px height", () => {
      const restore = mockHeightsBySelector({ "min-h-11": 44 });
      try {
        render(<ScheduledTaskListClient tasks={[task]} servers={servers} canCreate canManage />);
        // The row shows Run now and the "More actions" button; pause and delete are in its menu.
        const actionButtons = ["立即运行", MORE_ACTIONS];
        for (const label of actionButtons) {
          const btn = screen.getByRole("button", { name: label });
          expect(btn.getBoundingClientRect().height).toBeGreaterThanOrEqual(44);
        }
      } finally {
        restore();
      }
    });

    it("renders the new-task trigger with at least 44px height", () => {
      const restore = mockHeightsBySelector({ "min-h-11": 44 });
      try {
        render(<ScheduledTaskListClient tasks={[]} servers={servers} canCreate canManage />);
        const btn = screen.getByRole("button", { name: /^创建定时任务$/ });
        expect(btn.getBoundingClientRect().height).toBeGreaterThanOrEqual(44);
      } finally {
        restore();
      }
    });

    it("renders the create-task form with at least 44px height for primary action + cron presets", async () => {
      const restore = mockHeightsBySelector({ "min-h-11": 44 });
      try {
        const actor = userEvent.setup();
        render(<ScheduledTaskListClient tasks={[]} servers={servers} canCreate canManage />);
        await actor.click(screen.getByRole("button", { name: /^创建定时任务$/ }));

        expect(screen.getByRole("button", { name: "创建任务" }).getBoundingClientRect().height).toBeGreaterThanOrEqual(44);
        expect(screen.getByRole("button", { name: "取消" }).getBoundingClientRect().height).toBeGreaterThanOrEqual(44);

        // Cron presets are shared chips, sized from --control-height-sm (44px on touch).
        for (const label of ["每小时", "每天 3:00", "每5分钟"]) {
          expectTouchTarget(screen.getByRole("button", { name: label }));
        }
      } finally {
        restore();
      }
    });

    it("renders the delete-confirm dialog buttons with at least 44px height", async () => {
      const restore = mockHeightsBySelector({ "min-h-11": 44 });
      try {
        const actor = userEvent.setup();
        render(<ScheduledTaskListClient tasks={[task]} servers={servers} canCreate canManage />);
        await actor.click(await openRowMenuItem(actor, "删除"));
        const dialog = await screen.findByRole("dialog", { name: "确认删除定时任务" });
        expect(within(dialog).getByRole("button", { name: "确认删除" }).getBoundingClientRect().height).toBeGreaterThanOrEqual(44);
        expect(within(dialog).getByRole("button", { name: "取消" }).getBoundingClientRect().height).toBeGreaterThanOrEqual(44);
      } finally {
        restore();
      }
    });
  });
});

describe("ScheduledTaskListClient: runs, confirmation and approval floods", () => {
  beforeEach(() => {
    window.history.replaceState({}, "", "/scheduled-tasks");
    vi.clearAllMocks();
  });

  it("S1-P2-11: lists a task's recent runs with a way to their output and their command request", async () => {
    const actor = userEvent.setup();
    const recentRuns = [
      { id: "run_live", commandRequestId: "cmd_live", status: "RUNNING", manual: false, creatorName: "Alice", triggeredBy: null, dispatchedAt: "2026-01-02T02:00:00Z", completedAt: null },
      { id: "run_old", commandRequestId: "cmd_old", status: "SUPERSEDED", manual: true, creatorName: "Alice", triggeredBy: "Bob", dispatchedAt: "2026-01-01T02:00:00Z", completedAt: "2026-01-02T02:00:00Z" },
    ];
    render(<ScheduledTaskListClient tasks={[{ ...task, recentRuns }]} servers={servers} canCreate canManage />);
    await actor.click(screen.getByText("最近 2 次运行"));
    const rows = within(document.querySelector('[data-task-runs="task_1"]') as HTMLElement).getAllByRole("listitem");
    expect(rows).toHaveLength(2);
    // An expired, never-approved request says so instead of reading as a cancelled or failed run.
    expect(rows[1]).toHaveTextContent("已过期（被更新的一次取代）");
    expect(rows[1]).toHaveTextContent("任务创建者：Alice");
    expect(rows[1]).toHaveTextContent("手动触发人：Bob");
    expect(within(rows[0]!).getByRole("link", { name: "打开命令请求" })).toHaveAttribute("href", "/requests?requestId=cmd_live");
    expect(within(rows[0]!).getByRole("button", { name: "查看输出" })).toBeInTheDocument();
    // A task whose runs the reader may not see lists none.
    expect(screen.queryByText(/最近 0 次运行/)).not.toBeInTheDocument();
  });

  it("shows how the newest run ended as a badge, and an attempt that never became a run in its own words", () => {
    const run = { id: "run_1", commandRequestId: "cmd_1", status: "COMPLETED", manual: false, creatorName: null, triggeredBy: null, dispatchedAt: "2026-01-02T02:00:00.000Z", completedAt: "2026-01-02T02:00:09.000Z" };
    const done = { ...task, lastResult: "命令请求 cmd_1 已完成", lastRunAt: run.dispatchedAt, recentRuns: [run] };
    const { unmount } = render(<ScheduledTaskListClient tasks={[done]} servers={servers} canCreate canManage />);
    const log = screen.getByText("最近执行日志").parentElement!;
    expect(within(log).getByText("已完成")).toHaveAttribute("data-status-badge");
    expect(within(log).getByRole("button", { name: "查看输出" })).toBeInTheDocument();
    expect(within(log).queryByText(/cmd_1/)).not.toBeInTheDocument();
    unmount();
    // The next attempt found no server to run on: no run came of it, so the older run is not what happened last.
    render(<ScheduledTaskListClient tasks={[{ ...done, lastResult: "没有可用的目标节点", lastRunAt: "2026-01-03T02:00:00.000Z" }]} servers={servers} canCreate canManage />);
    expect(within(screen.getByText("最近执行日志").parentElement!).getByText("没有可用的目标节点")).toBeInTheDocument();
  });

  it("[F-15] asks before running a high-risk command unreviewed, says what will happen, and sends nothing when dismissed", async () => {
    const actor = userEvent.setup();
    render(<ScheduledTaskListClient tasks={[risky]} servers={servers} canCreate canManage />);
    await actor.click(screen.getByRole("button", { name: "立即运行" }));
    const dialog = await screen.findByRole("dialog", { name: /立即运行“清理日志”/ });
    // What will happen, why it asks, on how many servers, and the command itself.
    expect(dialog).toHaveTextContent("这是一条高风险命令：确认后会立即在 1 台服务器上执行，不经审批");
    expect(dialog).toHaveTextContent("删除整个目录，或目录中的所有内容。");
    expect(dialog).toHaveTextContent("北京机房");
    expect(dialog).toHaveTextContent("192.0.2.4:2222");
    expect(screen.getByRole("article", { hidden: true })).toHaveTextContent("192.0.2.4:2222");
    expect(dialog).toHaveTextContent("rm -rf /var/log/archive");
    await actor.click(within(dialog).getByRole("button", { name: "取消" }));
    expect(screen.queryByRole("dialog")).not.toBeInTheDocument();
    expect(api.patch).not.toHaveBeenCalled();
  });

  it("[R4-8] shows a command made from a template as a person would have typed it, with what is sent beneath", async () => {
    const actor = userEvent.setup();
    const sent = posixTemplateCommand('rm -rf "${VCH_DEPLOY_VALUE_1}"', ["/var/log/archive"], "VCH_DEPLOY_VALUE_");
    render(<ScheduledTaskListClient tasks={[{ ...risky, command: sent }]} servers={servers} canCreate canManage />);
    await actor.click(screen.getByRole("button", { name: "立即运行" }));
    const dialog = await screen.findByRole("dialog", { name: /立即运行“清理日志”/ });
    expect(dialog.querySelector("pre")).toHaveTextContent("rm -rf /var/log/archive");
    expect(dialog.querySelector("details")).toHaveTextContent("VCH_DEPLOY_VALUE_1");
  });

  it("S1-P1-9: warns when a short interval is combined with approval for every run, on the card and in the form", async () => {
    const actor = userEvent.setup();
    const frequent = { ...task, cronExpression: "*/5 * * * *", approvalRequired: true };
    const { unmount } = render(<ScheduledTaskListClient tasks={[frequent]} servers={servers} canCreate canManage />);
    expect(screen.getByText(/每 15 分钟或更短就会运行一次，且每次都需要审批/)).toBeInTheDocument();
    unmount();

    // Unattended, or on a slower schedule: nothing to warn about.
    const quiet = render(<ScheduledTaskListClient tasks={[{ ...frequent, approvalRequired: false }, { ...task, id: "task_2", approvalRequired: true }]} servers={servers} canCreate canManage canApprove />);
    expect(screen.queryByText(/每 15 分钟或更短/)).not.toBeInTheDocument();
    quiet.unmount();

    render(<ScheduledTaskListClient tasks={[]} servers={servers} canCreate canManage canApprove />);
    await actor.click(screen.getByRole("button", { name: "创建定时任务" }));
    await actor.click(screen.getByRole("button", { name: "每5分钟" }));
    // An approver's new task runs unattended: nothing to warn about until approval is ticked.
    expect(screen.queryByText(/每 15 分钟或更短/)).not.toBeInTheDocument();
    await actor.click(screen.getByRole("checkbox", { name: "每次运行前需要审批" }));
    expect(screen.getByText(/每 15 分钟或更短就会运行一次，且每次都需要审批/)).toBeInTheDocument();
    await actor.click(screen.getByRole("checkbox", { name: "每次运行前需要审批" }));
    expect(screen.queryByText(/每 15 分钟或更短/)).not.toBeInTheDocument();
  });

  it("wraps long command arguments in a bounded expandable block while keeping the verbatim command intact", () => {
    const longToken = `--token=${"a1b2c3d4".repeat(20)}`;
    const fullCommand = `curl -fsSL https://deploy.internal/hook ${longToken}`;
    render(<ScheduledTaskListClient tasks={[{ ...task, command: fullCommand }]} servers={servers} canCreate canManage />);
    const pre = screen.getByText(fullCommand);
    expect(pre.tagName).toBe("PRE");
    expect(pre.closest("details")?.querySelector("summary")).toHaveTextContent("查看完整命令");
  });
});
