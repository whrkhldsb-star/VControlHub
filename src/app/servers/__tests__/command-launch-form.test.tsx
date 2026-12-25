import { screen, waitFor, within } from "@testing-library/react";
import userEvent from "@testing-library/user-event";
import { beforeEach, describe, expect, it, vi } from "vitest";

import { ToastProvider } from "@/components/toast-provider";
import { renderWithI18n } from "@/lib/i18n/__tests__/test-helpers";
import { api } from "@/lib/http/api-client";
import { CommandLaunchForm } from "../command-launch-form";

const routerMocks = vi.hoisted(() => ({ push: vi.fn(), refresh: vi.fn() }));

vi.mock("next/navigation", () => ({
  useRouter: () => routerMocks,
}));

vi.mock("@/lib/http/api-client", () => ({
  api: { post: vi.fn() },
}));

const servers = [
  { id: "srv_1", name: "香港生产节点", host: "203.0.113.10" },
  { id: "srv_2", name: "东京生产节点", host: "203.0.113.11" },
];

const submitCommand = vi.fn();
const result = (id: string, status: string) => ({ command: { id, status, targets: [{}], riskLevel: "low", requiresApproval: status === "PENDING_APPROVAL" } });

describe("CommandLaunchForm", () => {
  beforeEach(() => {
    vi.clearAllMocks();
    submitCommand.mockReset();
    vi.mocked(api.post).mockImplementation(async (url, payload) => url === "/api/commands/preview" ? { preview: { riskLevel: "low", riskReasons: [], denylisted: false, requiresApproval: Boolean((payload as { approvalRequired?: boolean }).approvalRequired) } } : submitCommand(payload));
  });

  it("submits a direct command with explicit targets and shows the receipt in place", async () => {
    const actor = userEvent.setup();
    submitCommand.mockResolvedValue(result("cmd_1", "APPROVED"));
    renderWithI18n(
      <ToastProvider>
        <CommandLaunchForm servers={servers} allowDirectExecution />
      </ToastProvider>,
    );

    const submit = screen.getByRole("button", { name: "确认并立即执行" });
    expect(submit).toBeDisabled();
    await actor.type(screen.getByLabelText("任务名称"), "重启 nginx");
    await actor.type(screen.getByLabelText("命令内容"), "sudo systemctl restart nginx");
    await actor.type(screen.getByLabelText("执行原因"), "发布后重载");
    await actor.click(screen.getByText("香港生产节点"));
    await waitFor(() => expect(submit).toBeEnabled());
    // Ordinary work takes one click: the button says what it does, and the preview above names the targets.
    await actor.click(submit);
    expect(screen.queryByRole("dialog")).not.toBeInTheDocument();

    await waitFor(() => expect(api.post).toHaveBeenCalledWith(
      "/api/commands",
      expect.objectContaining({
        title: "重启 nginx",
        command: "sudo systemctl restart nginx",
        reason: "发布后重载",
        serverIds: ["srv_1"],
        submissionMode: "user",
        idempotencyKey: expect.stringMatching(/^command-ui:/),
      }),
    ));
    expect(await screen.findByText("命令已提交到执行队列。")).toBeInTheDocument();
    expect(submitCommand.mock.calls[0]![0]).not.toHaveProperty("approvalRequired");
    expect(routerMocks.push).not.toHaveBeenCalled();
  });

  it("shows unhealthy nodes but prevents selecting them", async () => {
    renderWithI18n(
      <ToastProvider>
        <CommandLaunchForm
          servers={[...servers, { id: "srv_bad", name: "故障节点", host: "203.0.113.12", available: false, unavailableReason: "最近健康检查失败" }]}
          allowDirectExecution
        />
      </ToastProvider>,
    );

    // Folded into one row under those that can be reached; opened, each says why.
    const fold = screen.getByText("1 台暂不可用").closest("details")!;
    expect(fold).not.toHaveAttribute("open");
    fold.open = true;
    const unavailable = screen.getByRole("checkbox", { name: /故障节点/ });
    expect(unavailable).toBeDisabled();
    expect(screen.getByText("最近健康检查失败")).toBeVisible();
  });

  it("supports selecting and clearing every enabled target", async () => {
    const actor = userEvent.setup();
    renderWithI18n(
      <ToastProvider>
        <CommandLaunchForm servers={servers} allowDirectExecution />
      </ToastProvider>,
    );

    await actor.click(screen.getByRole("button", { name: "选择全部已启用的服务器" }));
    expect(screen.getByText(/已选择 2 台/)).toBeInTheDocument();
    expect(screen.getAllByRole("checkbox", { checked: true })).toHaveLength(2);

    await actor.click(screen.getByRole("button", { name: "取消全选" }));
    expect(screen.getByText("请至少选择一台目标服务器。")).toBeInTheDocument();
  });

  it("defaults to approval and does not expose direct execution without permission", async () => {
    const actor = userEvent.setup();
    submitCommand.mockResolvedValue(result("cmd_2", "PENDING_APPROVAL"));
    renderWithI18n(
      <ToastProvider>
        <CommandLaunchForm servers={servers} allowDirectExecution={false} />
      </ToastProvider>,
    );

    expect(screen.queryByRole("button", { name: "立即执行" })).not.toBeInTheDocument();
    await actor.type(screen.getByLabelText("任务名称"), "检查磁盘");
    await actor.type(screen.getByLabelText("命令内容"), "df -h");
    await actor.click(screen.getByText("东京生产节点"));
    await screen.findByText("低");
    await actor.click(screen.getByRole("button", { name: "提交审批" }));

    await waitFor(() => expect(api.post).toHaveBeenCalledWith(
      "/api/commands",
      expect.objectContaining({ approvalRequired: true, submissionMode: "user", serverIds: ["srv_2"] }),
    ));
    expect(await screen.findByText("命令请求已提交，等待审批。")).toBeInTheDocument();
  });

  it("reuses the idempotency key when an unchanged submission is retried", async () => {
    const actor = userEvent.setup();
    submitCommand
      .mockRejectedValueOnce(new Error("connection lost"))
      .mockResolvedValueOnce(result("cmd_retry", "PENDING_APPROVAL"));
    renderWithI18n(
      <ToastProvider>
        <CommandLaunchForm servers={servers} allowDirectExecution={false} />
      </ToastProvider>,
    );

    await actor.type(screen.getByLabelText("任务名称"), "检查磁盘");
    await actor.type(screen.getByLabelText("命令内容"), "df -h");
    await actor.click(screen.getByText("香港生产节点"));
    const submit = screen.getByRole("button", { name: "提交审批" });
    await waitFor(() => expect(submit).toBeEnabled());
    await actor.click(submit);
    expect(await screen.findByText("connection lost")).toBeInTheDocument();
    await actor.click(submit);

    await waitFor(() => expect(submitCommand).toHaveBeenCalledTimes(2));
    const firstPayload = submitCommand.mock.calls[0]![0];
    const secondPayload = submitCommand.mock.calls[1]![0];
    expect(secondPayload.idempotencyKey).toBe(firstPayload.idempotencyKey);
  });

  it("asks once more before a high-risk command, and keeps a refusal in that dialog", async () => {
    // The dialog closed before the request was sent; the reason then appeared near the top of a long form,
    // with the button the user had pressed at the bottom of it.
    const actor = userEvent.setup();
    submitCommand
      .mockRejectedValueOnce(new Error("命令包含被策略禁止的内容"))
      .mockResolvedValueOnce(result("cmd_2", "APPROVED"));
    vi.mocked(api.post).mockImplementation(async (url, payload) => url === "/api/commands/preview"
      ? { preview: { riskLevel: "high", riskReasons: ["high.recursive_deletion"], denylisted: false, requiresApproval: false } } : submitCommand(payload));
    renderWithI18n(
      <ToastProvider>
        <CommandLaunchForm servers={servers} allowDirectExecution />
      </ToastProvider>,
    );
    await actor.type(screen.getByLabelText("任务名称"), "清理旧版本");
    await actor.type(screen.getByLabelText("命令内容"), "rm -rf /srv/app/old");
    await actor.type(screen.getByLabelText("执行原因"), "磁盘空间不足");
    await actor.click(screen.getByText("香港生产节点"));
    expect(await screen.findByText("删除整个目录，或目录中的所有内容。")).toBeVisible();
    await actor.click(screen.getByRole("button", { name: "确认并立即执行" }));
    expect(submitCommand).not.toHaveBeenCalled();
    const dialog = screen.getByRole("dialog", { name: "确认立即执行命令" });
    for (const text of ["rm -rf /srv/app/old", "香港生产节点", "磁盘空间不足"]) expect(dialog).toHaveTextContent(text);
    await actor.click(within(dialog).getByRole("button", { name: "确认执行" }));

    expect(await within(dialog).findByText("命令包含被策略禁止的内容")).toBeVisible();
    expect(screen.getByRole("dialog", { name: "确认立即执行命令" })).toBeInTheDocument();
    expect(routerMocks.push).not.toHaveBeenCalled();

    // Tried again from the dialog.
    await actor.click(within(dialog).getByRole("button", { name: "确认执行" }));
    expect(await screen.findByText("已批准")).toBeVisible();
  });

  it("shows a refused approval request next to the button that sent it", async () => {
    const actor = userEvent.setup();
    submitCommand.mockRejectedValueOnce(new Error("目标服务器已被停用"));
    renderWithI18n(
      <ToastProvider>
        <CommandLaunchForm servers={servers} allowDirectExecution={false} />
      </ToastProvider>,
    );
    await actor.type(screen.getByLabelText("任务名称"), "检查磁盘");
    await actor.type(screen.getByLabelText("命令内容"), "df -h");
    await actor.click(screen.getByText("香港生产节点"));
    const submit = screen.getByRole("button", { name: "提交审批" });
    await waitFor(() => expect(submit).toBeEnabled());
    await actor.click(submit);
    const alert = await screen.findByRole("alert");
    expect(alert).toHaveTextContent("目标服务器已被停用");
    // After the fields, right above the row with the button.
    expect(screen.getByLabelText("命令内容").compareDocumentPosition(alert) & Node.DOCUMENT_POSITION_FOLLOWING).toBeTruthy();
    expect(alert.compareDocumentPosition(submit) & Node.DOCUMENT_POSITION_FOLLOWING).toBeTruthy();
  });
});
