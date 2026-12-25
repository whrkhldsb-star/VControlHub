import { fireEvent, screen, waitFor, within } from "@testing-library/react";
import userEvent from "@testing-library/user-event";
import type { ReactNode } from "react";
import { beforeEach, describe, expect, it, vi } from "vitest";

import { api } from "@/lib/http/api-client";
import { renderWithI18n } from "@/lib/i18n/__tests__/test-helpers";
import { PlaybookListClient } from "../playbook-list-client";
import type { PlaybookRunDto as RunSummary } from "@/lib/playbook/run-dto";
import { reorderSteps } from "../playbook-types";
import { openRowMenuItem } from "@/test/row-actions";
import { entryControlId, NEW_ENTRY_BUTTON } from "@/lib/hooks/use-list-editor";

const addToastMock = vi.fn();

vi.mock("@/lib/http/api-client", () => ({ api: { get: vi.fn(), post: vi.fn(), patch: vi.fn(), delete: vi.fn() } }));
const refreshPage = vi.hoisted(() => vi.fn());
vi.mock("next/navigation", () => ({
  useRouter: () => ({ push: vi.fn(), refresh: refreshPage }),
  usePathname: () => "/playbooks",
  // The search box lives in the address (?q=…&highlight=…); outside the App Router the list reads the address bar.
  useSearchParams: () => null,
}));

vi.mock("@/components/toast-provider", () => ({
  useToast: () => ({ addToast: addToastMock }),
  ToastProvider: ({ children }: { children: ReactNode }) => children,
}));

const stepA = { id: "a", name: "第一步", type: "run_command" as const, config: { command: "echo first", serverIds: ["srv1"] }, retry: 0, timeoutSec: 60 };
const stepB = { id: "b", name: "第二步", type: "run_command" as const, config: { command: "echo second", serverIds: ["srv1"] }, retry: 0, timeoutSec: 60 };
const stepC = { id: "c", name: "第三步", type: "run_command" as const, config: { command: "echo third", serverIds: ["srv1"] }, retry: 0, timeoutSec: 60 };

const playbook = {
  id: "pb_1",
  name: "夜间维护",
  description: null,
  triggerType: "cron" as const,
  triggerConfig: { expression: "0 3 * * *" },
  steps: [stepA, stepB],
  chainRetry: 0,
  enabled: true,
  nextRunAt: "2026-01-02T03:00:00.000Z",
  lastTriggeredAt: null,
    ownerActive: true,
  createdAt: "2026-01-01T00:00:00.000Z",
};

const testServers = [
  { id: "srv1", name: "主节点", host: "10.0.0.1", enabled: true },
  { id: "srv2", name: "备节点", host: "10.0.0.2", enabled: true },
];

/** A run in progress, as the page and the runs API hand it out. */
const liveRun = (step: Partial<RunSummary["stepResults"][number]>, startedAt: string | null = null): RunSummary => ({
  id: "run_live", playbookId: "pb_1", status: "running", dryRun: false, triggerContext: null, triggerKey: null,
  stepPlan: [{ stepId: "a", name: "确认节点", targets: ["主节点"] }],
  stepResults: [{ stepId: "a", status: "running", startedAt: "2026-01-01T00:00:00.000Z", completedAt: "2026-01-01T00:00:01.000Z", summary: "", ...step }],
  errorMessage: null, startedAt, completedAt: null, createdById: "u1",
  createdAt: "2026-01-01T00:00:00.000Z", updatedAt: "2026-01-01T00:00:00.000Z",
});

function renderClient() {
  return renderWithI18n(
    <PlaybookListClient header={{ title: "运维编排" }} playbooks={[]} runsByPlaybook={{}} servers={testServers} canManage canRun />,
    { locale: "zh" },
  );
}

describe("Playbook step ordering", () => {
  it("reorders steps by active and target ids without mutating step payloads", () => {
    const reordered = reorderSteps([stepA, stepB, stepC], "c", "a");
    expect(reordered.map((step) => step.name)).toEqual(["第三步", "第一步", "第二步"]);
    expect(reordered[0]).toBe(stepC);
  });

  it("keeps the current order when the drag target is missing or unchanged", () => {
    const steps = [stepA, stepB, stepC];
    expect(reorderSteps(steps, "c", "missing")).toBe(steps);
    expect(reorderSteps(steps, "b", "b")).toBe(steps);
  });
});

describe("PlaybookListClient run feedback", () => {
  beforeEach(() => {
    vi.clearAllMocks();
  });

  it("shows real dry-run step counts instead of hard-coded 0/0", async () => {
    const user = userEvent.setup();
    vi.mocked(api.post).mockResolvedValueOnce({
      run: {
        id: "run_1",
        status: "completed",
        dryRun: true,
        startedAt: "2026-01-01T00:00:00.000Z",
        completedAt: "2026-01-01T00:00:01.000Z",
        errorMessage: null,
        stepResults: [
          { stepId: "a", status: "dry_run", summary: "dry-run: echo first" },
          { stepId: "b", status: "dry_run", summary: "dry-run: echo second" },
        ],
      },
    });

    renderWithI18n(<PlaybookListClient playbooks={[playbook]} runsByPlaybook={{ pb_1: [] }} servers={testServers} canManage canRun />, { locale: "zh" });

    await user.click(await openRowMenuItem(user, /Dry-run 演练/));

    await waitFor(() => expect(addToastMock).toHaveBeenCalledWith("success", "演练完成：2/2 步已规划，没有执行任何命令"));
    expect(api.post).toHaveBeenCalledWith("/api/playbooks/pb_1/dry-run");
  });
  it("surfaces failed dry-run status as an error toast instead of success", async () => {
    const user = userEvent.setup();
    vi.mocked(api.post).mockResolvedValueOnce({
      run: {
        id: "run_fail",
        status: "failed",
        dryRun: true,
        startedAt: "2026-01-01T00:00:00.000Z",
        completedAt: "2026-01-01T00:00:01.000Z",
        errorMessage: "boom",
        stepResults: [
          { stepId: "a", status: "failed", summary: "step failed" },
        ],
      },
    });

    renderWithI18n(<PlaybookListClient playbooks={[playbook]} runsByPlaybook={{ pb_1: [] }} servers={testServers} canManage canRun />, { locale: "zh" });

    await user.click(await openRowMenuItem(user, /Dry-run 演练/));

    await waitFor(() =>
      expect(addToastMock).toHaveBeenCalledWith(
        "error",
        expect.stringMatching(/失败|failed/i),
      ),
    );
    expect(addToastMock).not.toHaveBeenCalledWith("success", expect.anything());
  });

});

describe("Playbook actions that fail", () => {
  beforeEach(() => {
    vi.clearAllMocks();
  });

  const renderOne = () =>
    renderWithI18n(<PlaybookListClient playbooks={[playbook]} runsByPlaybook={{ pb_1: [] }} servers={testServers} canManage canRun />, { locale: "zh" });

  it("shows a refused deletion in the confirmation dialog, which stays open", async () => {
    // It went to the notice at the top of the page, behind the dialog.
    const user = userEvent.setup();
    vi.mocked(api.delete).mockRejectedValueOnce(new Error("Playbook 正在运行，无法删除"));
    renderOne();
    await user.click(await openRowMenuItem(user, "删除"));
    const dialog = screen.getByRole("dialog");
    await user.click(within(dialog).getByRole("button", { name: "确认删除" }));
    expect(await within(dialog).findByText("Playbook 正在运行，无法删除")).toBeInTheDocument();
    // Opened again, it starts clean.
    await user.click(within(dialog).getByRole("button", { name: "取消" }));
    await user.click(await openRowMenuItem(user, "删除"));
    expect(within(screen.getByRole("dialog")).queryByText("Playbook 正在运行，无法删除")).not.toBeInTheDocument();
  });

  it("names the switch by what it will do, and the result by what it did", async () => {
    // One button read "启用 / 停用" in both states, and the toast "启用状态已切换".
    const user = userEvent.setup();
    vi.mocked(api.get).mockResolvedValue({ playbooks: [{ ...playbook, enabled: false }], runsByPlaybook: {} });
    renderOne();
    const toggle = await openRowMenuItem(user, "停用");
    expect(screen.queryByRole("menuitem", { name: "启用" })).not.toBeInTheDocument();
    await user.click(toggle);
    expect(api.patch).toHaveBeenCalledWith("/api/playbooks/pb_1", { id: "pb_1", enabled: false });
    expect(refreshPage).toHaveBeenCalled();
    expect(api.get).not.toHaveBeenCalledWith("/api/playbooks");
    await waitFor(() => expect(addToastMock).toHaveBeenCalledWith("success", "已停用“夜间维护”"));
    vi.mocked(api.get).mockReset();
  });

  it("names the run that could not start, where the click was", async () => {
    // The fallback read "加载 Playbook 列表失败", in a notice at the top of a list that can be pages long.
    const user = userEvent.setup();
    vi.mocked(api.post).mockRejectedValueOnce({ status: 500 });
    renderOne();
    await user.click(screen.getByRole("button", { name: "立即运行" }));
    const runDialog = screen.getByRole("dialog");
    await user.click(within(runDialog).getByRole("button", { name: "立即运行" }));
    await waitFor(() => expect(addToastMock).toHaveBeenCalledWith("error", "运行 Playbook 失败"));

    vi.mocked(api.post).mockRejectedValueOnce(new Error("目标服务器已停用"));
    await user.click(await openRowMenuItem(user, /Dry-run 演练/));
    await waitFor(() => expect(addToastMock).toHaveBeenCalledWith("error", "目标服务器已停用"));
  });
});

describe("PlaybookListClient sortable steps", () => {
  beforeEach(() => {
    vi.clearAllMocks();
    vi.mocked(api.post).mockResolvedValue({ playbook: { id: "pb_1", steps: [] } });
    vi.mocked(api.get).mockResolvedValue({ playbooks: [] });
  });

  it("renders accessible drag handles and submits the current step order", async () => {
    const user = userEvent.setup();
    renderClient();

    await user.click(screen.getAllByRole("button", { name: /新建 Playbook/ })[0]!);
    const name = await screen.findByLabelText("Playbook 名称");
    expect(name).toHaveFocus();
    await user.type(name, "夜间维护");

    const addStepButton = screen.getByRole("button", { name: /添加步骤/ });
    await user.click(addStepButton);
    await user.click(addStepButton);

    expect(screen.getByRole("button", { name: "拖拽排序第 1 个步骤" })).toBeInTheDocument();
    expect(screen.getByRole("button", { name: "拖拽排序第 2 个步骤" })).toBeInTheDocument();
    expect(screen.getByRole("button", { name: "拖拽排序第 3 个步骤" })).toBeInTheDocument();

    const stepNameInputs = screen.getAllByLabelText("步骤名称");
    await user.type(stepNameInputs[0]!, "第一步");
    await user.type(stepNameInputs[1]!, "第二步");
    await user.type(stepNameInputs[2]!, "第三步");

    const commandBoxes = screen.getAllByPlaceholderText("docker compose up -d");
    await user.type(commandBoxes[0]!, "echo first");
    await user.type(commandBoxes[1]!, "echo second");
    await user.type(commandBoxes[2]!, "echo third");
    const variables = screen.getAllByLabelText("命令变量（JSON 对象，可选）")[1]!;
    fireEvent.change(variables, { target: { value: '{"version":2}' } });
    expect(variables).toBeInvalid();
    fireEvent.change(variables, { target: { value: '{"version":"2"}' } });
    expect(variables).toBeValid();

    // Select at least one target VPS per run_command step (required by schema).
    const checkboxes = screen.getAllByRole("checkbox");
    // 3 steps × 2 servers = 6 checkboxes; pick first server on each step (indices 0,2,4)
    await user.click(checkboxes[0]!);
    await user.click(checkboxes[2]!);
    await user.click(checkboxes[4]!);

    await user.click(screen.getByRole("button", { name: "保存 Playbook" }));

    await waitFor(() => expect(api.post).toHaveBeenCalledWith("/api/playbooks", expect.anything()));
    const body = vi.mocked(api.post).mock.calls[0]![1] as { steps: { name: string; config: { serverIds: string[] } }[] };
    expect(body.steps.map(step => step.name)).toEqual(["第一步", "第二步", "第三步"]);
    expect(body.steps[1]?.config).toMatchObject({ variables: { version: "2" } });
    for (const step of body.steps) {
      expect(step.config.serverIds).toEqual(["srv1"]);
    }
    await waitFor(() => expect(addToastMock).toHaveBeenCalledWith("success", "Playbook 已创建"));
    expect(document.getElementById(NEW_ENTRY_BUTTON)).toHaveFocus();
  });
});

describe("PlaybookListClient editing", () => {
  beforeEach(() => {
    vi.clearAllMocks();
    vi.mocked(api.get).mockResolvedValue({ playbooks: [] });
    vi.mocked(api.patch).mockResolvedValue({ playbook: { id: "pb_1", steps: [] } });
  });

  // The page offered run, switch, claim and delete: changing one command meant deleting the playbook and
  // building it again. The form opens with the playbook's own values and saves them as a PATCH.
  it("opens a playbook in the form with its values and saves the changes to it", async () => {
    const user = userEvent.setup();
    renderWithI18n(
      <PlaybookListClient playbooks={[playbook]} runsByPlaybook={{}} servers={testServers} canManage canRun />,
      { locale: "zh" },
    );

    await user.click(await openRowMenuItem(user, "编辑"));
    expect(screen.getByRole("heading", { name: "编辑 Playbook：夜间维护" })).toBeInTheDocument();
    expect(await screen.findByLabelText("Playbook 名称")).toHaveValue("夜间维护");
    expect(screen.getAllByLabelText("步骤名称").map((input) => (input as HTMLInputElement).value)).toEqual(["第一步", "第二步"]);
    expect(screen.getByLabelText("Cron 表达式（5 字段）")).toHaveValue("0 3 * * *");
    // One form at a time: the list's edit items wait for it, and say why.
    const edit = await openRowMenuItem(user, /^编辑/);
    expect(edit).toHaveAttribute("aria-disabled", "true");
    expect(edit).toHaveTextContent("先保存或取消上方正在填写的表单");
    await user.keyboard("{Escape}");

    const name = screen.getByLabelText("Playbook 名称");
    await user.clear(name);
    await user.type(name, "夜间维护（新）");
    await user.click(screen.getByRole("button", { name: "保存修改" }));

    // Only the name changed, so only the name is sent: a re-sent trigger takes playbook:run.
    await waitFor(() => expect(api.patch).toHaveBeenCalledWith("/api/playbooks/pb_1", { id: "pb_1", name: "夜间维护（新）" }));
    expect(addToastMock).toHaveBeenCalledWith("success", "已保存对“夜间维护（新）”的修改");
    await waitFor(() => expect(screen.queryByRole("button", { name: "保存修改" })).not.toBeInTheDocument());
  });

  // Changing when a saved playbook runs takes playbook:run: the server refused it after the fact.
  it("keeps the trigger, switch and retries of a saved playbook fixed without the run permission", async () => {
    const user = userEvent.setup();
    renderWithI18n(
      <PlaybookListClient playbooks={[playbook]} runsByPlaybook={{}} servers={testServers} canManage canRun={false} />,
      { locale: "zh" },
    );

    await user.click(await openRowMenuItem(user, "编辑"));
    expect(await screen.findByLabelText("Cron 表达式（5 字段）")).toBeDisabled();
    expect(screen.getByRole("radio", { name: "指标触发器" })).toBeDisabled();
    expect(screen.getByLabelText("启用")).toBeDisabled();
    expect(screen.getByText("触发方式、启用状态和重试次数需要 Playbook 运行权限才能修改")).toBeInTheDocument();
    // What it may change stays open.
    expect(screen.getByLabelText("Playbook 名称")).toBeEnabled();
  });
});

describe("Playbooks: manual trigger, stopping a run, readable step results (Fable W2B)", () => {
  beforeEach(() => {
    vi.clearAllMocks();
  });

  it("S1-P1-8: creates a manual-only playbook with no schedule or metric to fill in", async () => {
    const user = userEvent.setup();
    vi.mocked(api.get).mockResolvedValue({ playbooks: [] });
    renderClient();
    await user.click(screen.getAllByRole("button", { name: /新建 Playbook/ })[0]!);
    await user.type(await screen.findByLabelText("Playbook 名称"), "重启应用");
    await user.click(screen.getByRole("radio", { name: "仅手动" }));
    // Nothing to configure: the cron and metric fields are gone, and the form says when it will run.
    expect(screen.queryByLabelText("Cron 表达式")).not.toBeInTheDocument();
    expect(screen.getByText(/只有在有人点击“运行”，或告警规则调用它时才会执行/)).toBeInTheDocument();
    await user.type(screen.getByLabelText("步骤名称"), "重启");
    await user.type(screen.getByPlaceholderText("docker compose up -d"), "systemctl restart app");
    await user.click(screen.getAllByRole("checkbox")[0]!);
    await user.click(screen.getByRole("button", { name: "保存 Playbook" }));
    await waitFor(() => expect(api.post).toHaveBeenCalledWith("/api/playbooks", expect.objectContaining({ triggerType: "manual", triggerConfig: {} })));
  });

  it("S1-P1-8: a disabled playbook can still be dry-run, and a manual one says when it runs", async () => {
    const user = userEvent.setup();
    renderWithI18n(
      <PlaybookListClient playbooks={[{ ...playbook, triggerType: "manual" as const, triggerConfig: {}, enabled: false, nextRunAt: null }]} runsByPlaybook={{ pb_1: [] }} servers={testServers} canManage canRun />,
      { locale: "zh" },
    );
    expect(screen.getByRole("button", { name: "立即运行" })).toBeDisabled();
    expect(await openRowMenuItem(user, /Dry-run 演练/)).not.toHaveAttribute("aria-disabled");
    expect(screen.getByText("仅在手动运行或被告警规则调用时执行。")).toBeInTheDocument();
  });

  it("Ops polish: an enabled cron playbook with no next run says its schedule is invalid", () => {
    renderWithI18n(
      <PlaybookListClient playbooks={[{ ...playbook, nextRunAt: null }]} runsByPlaybook={{ pb_1: [] }} servers={testServers} canManage canRun />,
      { locale: "zh" },
    );
    expect(screen.getByText("定时无效")).toBeInTheDocument();
    expect(screen.getByText(/Cron 表达式无法计算出下一次运行时间/)).toBeInTheDocument();
  });

  it("shows the frozen steps, targets and unstarted work, and expands a redacted dry-run command", async () => {
    const user = userEvent.setup();
    const run: RunSummary = {
      ...liveRun({ status: "dry_run", summaryCode: "dry_run" }), status: "completed", dryRun: true,
      stepPlan: [
        { stepId: "a", name: "Check site", targets: ["Beijing"], preview: "echo beijing [REDACTED]" },
        { stepId: "b", name: "Record result", targets: ["Shanghai"] },
      ],
    };
    renderWithI18n(<PlaybookListClient playbooks={[playbook]} runsByPlaybook={{ pb_1: [run] }} servers={testServers} canManage canRun canReadCommands />, { locale: "en" });
    await user.click(screen.getByText("Last 1 run"));
    expect(screen.getByText("1. Check site")).toBeVisible();
    expect(screen.getByText("Target: Beijing")).toBeVisible();
    expect(screen.getByText("2. Record result")).toBeVisible();
    expect(screen.getByText("Not started")).toBeVisible();
    await user.click(screen.getByText("View redacted command"));
    expect(screen.getByText("echo beijing [REDACTED]")).toBeVisible();
  });

  it("[F-16] says which step failed, how, and the error's first line on the failed run's own line", async () => {
    const user = userEvent.setup();
    const failed: RunSummary = {
      ...liveRun({ status: "failed", summaryCode: "command_failed", commandRequestId: "cmd_2", error: "command request cmd_2 ended with FAILED" }, "2026-01-01T00:00:00.000Z"),
      id: "run_failed", status: "failed", errorMessage: "command request cmd_2 ended with FAILED",
      stepPlan: [{ stepId: "z", name: "检查", targets: ["主节点"] }, { stepId: "a", name: "重启应用", targets: ["主节点"] }],
      failure: { stepId: "a", serverName: "主节点", exitCode: 3, stderr: "Job for app.service failed because the control process exited with error code." },
    };
    renderWithI18n(<PlaybookListClient playbooks={[playbook]} runsByPlaybook={{ pb_1: [failed] }} servers={testServers} canManage canRun canReadCommands />, { locale: "zh" });
    await user.click(screen.getByText("最近 1 次运行"));
    expect(screen.getByText("第 2 步“重启应用”失败：退出码 3")).toBeInTheDocument();
    expect(screen.getByText("Job for app.service failed because the control process exited with error code.")).toBeInTheDocument();
    expect(screen.queryByText(/ended with FAILED|cmd_2/)).not.toBeInTheDocument();
  });

  it("[F-16] opens the run history on a dry run started here and says how it went", async () => {
    const user = userEvent.setup();
    const planned: RunSummary = { ...liveRun({ status: "dry_run", summaryCode: "dry_run" }), id: "run_dry", status: "completed", dryRun: true };
    vi.mocked(api.post).mockResolvedValue({ run: planned });
    renderWithI18n(<PlaybookListClient playbooks={[playbook]} runsByPlaybook={{ pb_1: [] }} servers={testServers} canManage canRun canReadCommands />, { locale: "zh" });
    await user.click(await openRowMenuItem(user, /演练/));
    await waitFor(() => expect(addToastMock).toHaveBeenCalledWith("success", "演练完成：1/1 步已规划，没有执行任何命令"));
    expect(screen.getByText("演练：已规划，未执行")).toBeVisible();
  });

  it("S1-P2-12 / S5-P2-10: stops a running run after confirmation, words step results itself and links their command", async () => {
    const user = userEvent.setup();
    const running = liveRun(
      { status: "failed", summaryCode: "command_failed", commandRequestId: "cmd_1", error: "command request cmd_1 ended with FAILED" },
      "2026-01-01T00:00:00.000Z",
    );
    vi.mocked(api.get).mockResolvedValue({ runs: [{ ...running, status: "cancelled" }] });
    vi.mocked(api.post).mockResolvedValue({ run: { ...running, status: "cancelled" } });
    renderWithI18n(
      <PlaybookListClient playbooks={[playbook]} runsByPlaybook={{ pb_1: [running] }} servers={testServers} canManage canRun canReadCommands />,
      { locale: "zh" },
    );
    await user.click(screen.getByText("最近 1 次运行"));
    // The reader's language, not the worker's "command request cmd_1 ended with FAILED", and no request id: the link has it.
    expect(screen.getByText("命令执行失败")).toBeInTheDocument();
    expect(screen.queryByText(/cmd_1/)).not.toBeInTheDocument();
    expect(screen.queryByText(/ended with FAILED/)).not.toBeInTheDocument();
    expect(screen.getByRole("link", { name: /查看步骤 确认节点 的命令与输出/ })).toHaveAttribute("href", "/requests?requestId=cmd_1");

    await user.click(screen.getByRole("button", { name: "停止运行" }));
    expect(api.post).not.toHaveBeenCalled();
    const dialog = screen.getByRole("dialog");
    expect(dialog).toHaveTextContent("当前步骤正在等待的命令也会被取消");
    await user.click(within(dialog).getByRole("button", { name: "停止运行" }));
    await waitFor(() => expect(api.post).toHaveBeenCalledWith("/api/playbooks/pb_1/runs/run_live/cancel"));
    await waitFor(() => expect(addToastMock).toHaveBeenCalledWith("success", expect.stringContaining("已停止")));
    // The history was read again: the run shows as cancelled and offers nothing more to stop.
    await waitFor(() => expect(screen.queryByRole("button", { name: "停止运行" })).not.toBeInTheDocument());
  });

  it("[G-09] says on the card which step a run is at, and offers to stop it where one would start it", async () => {
    const user = userEvent.setup();
    const run = { ...liveRun({}), stepPlan: [{ stepId: "a", name: "确认节点", targets: [] }, { stepId: "b", name: "重启", targets: [] }],
      stepResults: [{ stepId: "a", status: "ok", startedAt: "2026-01-01T00:00:00.000Z", completedAt: "2026-01-01T00:00:01.000Z", summary: "" }, { stepId: "b", status: "running", startedAt: "2026-01-01T00:00:01.000Z", completedAt: "", summary: "" }] } as RunSummary;
    renderWithI18n(<PlaybookListClient playbooks={[playbook]} runsByPlaybook={{ pb_1: [run] }} servers={testServers} canManage canRun />, { locale: "zh" });
    expect(screen.getByText("运行中 · 第 2/2 步")).toBeInTheDocument();
    expect(screen.queryByRole("button", { name: "立即运行" })).toBeNull();
    expect(screen.getByRole("button", { name: "停止运行" })).toBeInTheDocument();
    // Another run beside it is a choice of its own, and says so.
    await user.click(await openRowMenuItem(user, "并排再运行一次"));
    expect(screen.getByRole("dialog", { name: "立即运行“夜间维护”？" })).toHaveTextContent("它的上一次运行还没有结束");
  });

  it("S1-P2-12: offers no stop button without playbook:run, and no command link without command:read", async () => {
    const user = userEvent.setup();
    const running = liveRun({ summaryCode: "command_dispatched", commandRequestId: "cmd_1" });
    renderWithI18n(<PlaybookListClient playbooks={[playbook]} runsByPlaybook={{ pb_1: [running] }} servers={testServers} canManage={false} canRun={false} />, { locale: "zh" });
    await user.click(screen.getByText("最近 1 次运行"));
    expect(screen.queryByRole("button", { name: "停止运行" })).not.toBeInTheDocument();
    expect(screen.queryByRole("link", { name: /查看步骤/ })).not.toBeInTheDocument();
  });

  it("hands focus back to the header create button after saving the first playbook from the empty state, and to the card's menu on cancel", async () => {
    const user = userEvent.setup();
    vi.mocked(api.post).mockResolvedValue({ playbook: { id: "pb_1", steps: [] } });
    const { rerender } = renderClient();

    await user.click(screen.getAllByRole("button", { name: "新建 Playbook" })[1]!);
    const nameInput = await screen.findByLabelText("Playbook 名称");
    expect(nameInput).toHaveFocus();
    await user.type(nameInput, "夜间维护");
    await user.click(screen.getByRole("radio", { name: "仅手动" }));
    await user.type(screen.getByLabelText("步骤名称"), "第一步");
    await user.type(screen.getByPlaceholderText("docker compose up -d"), "echo ok");
    await user.click(screen.getAllByRole("checkbox")[0]!);
    await user.click(screen.getByRole("button", { name: "保存 Playbook" }));

    await waitFor(() => expect(document.getElementById(NEW_ENTRY_BUTTON)).toHaveFocus());
    expect(refreshPage).toHaveBeenCalled();
    rerender(<PlaybookListClient header={{ title: "运维编排" }} playbooks={[playbook]} runsByPlaybook={{}} servers={testServers} canManage canRun />);

    // Edit is in the card's menu: cancelling the form hands focus back to the menu's button.
    await user.click(await openRowMenuItem(user, "编辑"));
    expect(await screen.findByLabelText("Playbook 名称")).toHaveFocus();
    await user.click(screen.getByRole("button", { name: "取消" }));
    await waitFor(() => expect(document.getElementById(entryControlId("pb_1"))).toHaveFocus());
    expect(document.getElementById(entryControlId("pb_1"))).toHaveAccessibleName("夜间维护 的更多操作");
  });
});
