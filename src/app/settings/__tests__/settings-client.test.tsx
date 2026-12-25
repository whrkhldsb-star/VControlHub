import { act, fireEvent, screen, waitFor, within } from "@testing-library/react";
import userEvent from "@testing-library/user-event";
import { beforeEach, describe, expect, it, vi } from "vitest";

import { SettingsClient } from "../settings-client";
import { renderWithI18n as renderWithLocale } from "@/lib/i18n/__tests__/test-helpers";
import { formatDateTime } from "@/lib/datetime/format";
import { getActiveWorkSnapshot, resetActiveWorkRegistryForTests } from "@/lib/forms/active-work-guard";
import { requestNavigation } from "@/lib/forms/navigation-request";

// Wrap with I18nProvider (zh default) so `t(key)` resolves to the original
// Chinese strings these assertions still expect — without it, t(key) returns
// the key itself and `getByLabelText("平台名称")` would fail because the
// rendered label would be "settingsPage.fields.platformName".
const render = (ui: React.ReactElement) => renderWithLocale(ui, { locale: "zh" });

const refreshMock = vi.fn();
const pushMock = vi.fn();

vi.mock("@/lib/http/api-client", () => ({ api: { patch: vi.fn() } }));

vi.mock("next/navigation", () => ({
  useRouter: () => ({ refresh: refreshMock, push: pushMock }),
}));

import { api } from "@/lib/http/api-client";

describe("SettingsClient", () => {
  beforeEach(() => {
    vi.mocked(api.patch).mockReset();
    refreshMock.mockReset();
    pushMock.mockReset();
  });

  it("persists edited settings through the settings API", async () => {
    const user = userEvent.setup();
    vi.mocked(api.patch).mockResolvedValueOnce({ success: true });

    render(<SettingsClient visibleSectionIds={["platform", "dashboard"]} settings={{ "platform.name": "旧名称", "platform.logo": "" }} />);
    const input = screen.getByLabelText("平台名称");
    await user.clear(input);
    await user.type(input, "新平台名称");
    await user.click(screen.getAllByRole("button", { name: "保存" })[0]!);

    await waitFor(() => {
      expect(api.patch).toHaveBeenCalledWith("/api/settings", { "platform.name": "新平台名称" });
    });
    expect(await screen.findByText(/设置已保存/)).toBeInTheDocument();
    expect(screen.getByText(/平台信息已保存/)).toBeInTheDocument();
  });

  it("treats *** in a non-secret field as plain text, not the secret sentinel", async () => {
    const user = userEvent.setup();
    vi.mocked(api.patch).mockResolvedValueOnce({ success: true });

    render(<><SettingsClient visibleSectionIds={["platform", "dashboard"]} settings={{ "platform.name": "旧名称", "platform.logo": "" }} /><a href="/servers">前往节点</a></>);
    const input = screen.getByLabelText("平台名称");
    await user.clear(input);
    await user.type(input, "***");
    await user.click(screen.getAllByRole("button", { name: "保存" })[0]!);

    await waitFor(() => expect(api.patch).toHaveBeenCalledOnce());
    expect(vi.mocked(api.patch).mock.calls[0]![1]).toMatchObject({ "platform.name": "***" });
    expect(await screen.findByText(/设置已保存/)).toBeInTheDocument();
    // Saved like any other text: still shown, and no longer a pending edit.
    expect(input).toHaveValue("***");
    await user.click(screen.getByRole("link", { name: "前往节点" }));
    expect(screen.queryByRole("dialog", { name: "有设置尚未保存" })).not.toBeInTheDocument();
  });

  it("counts unsaved sections as work a customer switch would discard, until they are saved", async () => {
    // The customer switcher asks before reloading the workspace, but the settings page never said it had unsaved edits.
    resetActiveWorkRegistryForTests();
    const user = userEvent.setup();
    vi.mocked(api.patch).mockResolvedValueOnce({ success: true });
    const view = render(<SettingsClient visibleSectionIds={["platform", "dashboard"]} settings={{ "platform.name": "旧名称", "platform.logo": "" }} />);
    expect(getActiveWorkSnapshot().dirtyForms).toBe(0);

    const input = screen.getByLabelText("平台名称");
    await user.clear(input);
    await user.type(input, "新平台名称");
    expect(getActiveWorkSnapshot().dirtyForms).toBe(1);

    await user.click(screen.getAllByRole("button", { name: "保存" })[0]!);
    await waitFor(() => expect(getActiveWorkSnapshot().dirtyForms).toBe(0));
    view.unmount();
    resetActiveWorkRegistryForTests();
  });

  it("protects unsaved changes during client-side navigation", async () => {
    const user = userEvent.setup();
    render(<><SettingsClient visibleSectionIds={["platform", "dashboard"]} settings={{ "platform.name": "旧名称", "platform.logo": "" }} /><a href="/servers">前往节点</a></>);
    await user.clear(screen.getByLabelText("平台名称"));
    await user.type(screen.getByLabelText("平台名称"), "未保存名称");

    await user.click(screen.getByRole("link", { name: "前往节点" }));
    expect(pushMock).not.toHaveBeenCalled();
    const dialog = screen.getByRole("dialog", { name: "有设置尚未保存" });
    expect(dialog).toHaveTextContent("当前有 1 项更改尚未保存");
    await user.click(screen.getByRole("button", { name: "放弃更改并离开" }));
    expect(pushMock).toHaveBeenCalledWith("/servers");
  });

  it("asks before the browser's Back throws unsaved sections away", async () => {
    // Only a tab close was guarded: Back left the page and the edits without a word.
    const user = userEvent.setup();
    const go = vi.spyOn(window.history, "go").mockImplementation(() => undefined);
    try {
      render(<SettingsClient visibleSectionIds={["platform", "dashboard"]} settings={{ "platform.name": "旧名称", "platform.logo": "" }} />);
      await user.clear(screen.getByLabelText("平台名称"));
      await user.type(screen.getByLabelText("平台名称"), "未保存名称");

      act(() => {
        window.dispatchEvent(new PopStateEvent("popstate", { state: null }));
      });
      const dialog = await screen.findByRole("dialog", { name: "有设置尚未保存" });
      expect(dialog).toHaveTextContent("当前有 1 项更改尚未保存");
      expect(go).not.toHaveBeenCalled();
      await user.click(screen.getByRole("button", { name: "放弃更改并离开" }));
      expect(go).toHaveBeenCalledWith(-2);
    } finally {
      go.mockRestore();
    }
  });

  it("defers cross-customer notification links to their own scope-switch dialog and guards GlobalSearch navigation", async () => {
    const user = userEvent.setup();
    const scopeClick = vi.fn((event: React.MouseEvent<HTMLAnchorElement>) => event.preventDefault());
    render(
      <>
        <SettingsClient visibleSectionIds={["platform", "dashboard"]} settings={{ "platform.name": "旧名称", "platform.logo": "" }} />
        <a href="/servers" data-scope-switch-link="true" onClick={scopeClick}>跨客户通知</a>
      </>,
    );
    await user.clear(screen.getByLabelText("平台名称"));
    await user.type(screen.getByLabelText("平台名称"), "未保存名称");

    await user.click(screen.getByRole("link", { name: "跨客户通知" }));
    expect(scopeClick).toHaveBeenCalledOnce();
    expect(screen.queryByRole("dialog", { name: "有设置尚未保存" })).not.toBeInTheDocument();

    const fallbackNavigate = vi.fn();
    act(() => {
      requestNavigation("/files", fallbackNavigate);
    });
    expect(fallbackNavigate).not.toHaveBeenCalled();
    expect(await screen.findByRole("dialog", { name: "有设置尚未保存" })).toBeInTheDocument();
    await user.click(screen.getByRole("button", { name: "放弃更改并离开" }));
    expect(pushMock).toHaveBeenCalledWith("/files");
  });

  it("validates platform settings before calling the API", async () => {
    const user = userEvent.setup();
    vi.mocked(api.patch).mockResolvedValueOnce({ success: true });

    render(<SettingsClient visibleSectionIds={["platform", "dashboard"]} settings={{ "platform.name": "旧名称", "platform.logo": "ftp://example.com/logo.png" }} />);
    // Save is enabled once something in the section changed; every field of it is checked then.
    fireEvent.change(screen.getByLabelText("平台名称"), { target: { value: "新名称" } });
    await user.click(screen.getAllByRole("button", { name: "保存" })[0]!);

    expect(screen.getByText("Logo URL 只支持 http(s) 或站内路径")).toBeInTheDocument();
    expect(api.patch).not.toHaveBeenCalled();
  });

  it("shows API errors instead of falsely reporting success", async () => {
    const user = userEvent.setup();
    vi.mocked(api.patch).mockRejectedValueOnce(new Error("权限不足"));

    render(<SettingsClient visibleSectionIds={["platform", "dashboard"]} settings={{ "platform.name": "旧名称", "platform.logo": "" }} />);
    fireEvent.change(screen.getByLabelText("平台名称"), { target: { value: "更新" } });
    await user.click(screen.getAllByRole("button", { name: "保存" })[0]!);

    expect(await screen.findByText("权限不足")).toBeInTheDocument();
    expect(screen.queryByText(/设置已保存/)).not.toBeInTheDocument();
  });

  it("persists edited runtime settings through the settings API", async () => {
    const user = userEvent.setup();
    vi.mocked(api.patch).mockResolvedValueOnce({ success: true });

    render(<SettingsClient visibleSectionIds={["runtime", "jobs"]} settings={{ "runtime.commandExecutionTimeoutMs": "300000", "runtime.commandOutputLimitBytes": "262144", "runtime.commandStaleRunningAfterMs": "600000", "runtime.commandExecutionHeartbeatMs": "60000", "runtime.commandReconcileIntervalMs": "60000", "runtime.sftpSyncDirectoryTimeoutMs": "60000", "runtime.sshWsHeartbeatIntervalMs": "25000", "runtime.sshIdleTimeoutSec": "600", "runtime.operationTaskListLimit": "100", "runtime.aiProviderListLimit": "100", "runtime.aiConversationListLimit": "200" }} />);
    await user.clear(screen.getByLabelText("命令执行超时（毫秒）"));
    await user.type(screen.getByLabelText("命令执行超时（毫秒）"), "120000");
    // runtime.commandExecutionTimeoutMs is a high-risk field, so Save opens the confirm modal
    await user.click(within(document.getElementById("runtime")!).getByRole("button", { name: "保存" }));
    await screen.findByTestId("high-risk-confirm-modal");
    await user.click(screen.getByRole("button", { name: "确认保存" }));

    await waitFor(() => {
      expect(api.patch).toHaveBeenCalledWith("/api/settings", { "runtime.commandExecutionTimeoutMs": "120000" });
    });
  });

  it("does not pin inherited (env/default) runtime values into the database on save", async () => {
    const user = userEvent.setup();
    vi.mocked(api.patch).mockResolvedValueOnce({ success: true });
    const values = { "runtime.commandExecutionTimeoutMs": "300000", "runtime.commandOutputLimitBytes": "262144", "runtime.commandStaleRunningAfterMs": "600000", "runtime.commandExecutionHeartbeatMs": "60000", "runtime.commandReconcileIntervalMs": "45000", "runtime.sftpSyncDirectoryTimeoutMs": "60000", "runtime.sshWsHeartbeatIntervalMs": "25000", "runtime.sshIdleTimeoutSec": "600", "runtime.operationTaskListLimit": "100", "runtime.aiProviderListLimit": "100", "runtime.aiConversationListLimit": "200" };
    const summary = (key: string, value: number, source: "environment" | "default" | "database") => ({
      key, unit: "", env: "X", value, defaultValue: value, min: 1, max: 10_000_000, source, applies: "settingsClient.runtime.applies.scanTimer", requiresRestart: false,
    });
    render(<SettingsClient visibleSectionIds={["runtime", "jobs"]} settings={values} runtimeSettings={[
      summary("runtime.commandReconcileIntervalMs", 45000, "environment"),
      summary("runtime.commandOutputLimitBytes", 262144, "default"),
      summary("runtime.commandExecutionTimeoutMs", 300000, "default"),
      summary("runtime.sshIdleTimeoutSec", 600, "database"),
    ]} />);
    await user.clear(screen.getByLabelText("命令执行超时（毫秒）"));
    await user.type(screen.getByLabelText("命令执行超时（毫秒）"), "120000");
    await user.click(within(document.getElementById("runtime")!).getByRole("button", { name: "保存" }));
    await screen.findByTestId("high-risk-confirm-modal");
    await user.click(screen.getByRole("button", { name: "确认保存" }));

    await waitFor(() => expect(api.patch).toHaveBeenCalled());
    const body = vi.mocked(api.patch).mock.calls[0]![1];
    // Edited: sent. Inherited and unchanged (env 45000, default 262144): left alone. Unchanged database overrides are left alone too.
    expect(body).toMatchObject({ "runtime.commandExecutionTimeoutMs": "120000" });
    expect(body).not.toHaveProperty("runtime.commandReconcileIntervalMs");
    expect(body).not.toHaveProperty("runtime.commandOutputLimitBytes");
    expect(body).not.toHaveProperty("runtime.sshIdleTimeoutSec");
  });

  it("keeps runtime setting labels visible and grouped for visual usability", () => {
    render(<SettingsClient visibleSectionIds={["runtime", "jobs"]} settings={{}} />);

    const runtimeSection = screen.getByRole("heading", { name: /运行参数/ }).closest("section");
    expect(runtimeSection).toHaveAttribute("id", "runtime");
    expect(runtimeSection?.querySelector(".md\\:grid-cols-2")).not.toBeNull();

    const commandTimeout = screen.getByLabelText("命令执行超时（毫秒）");
    // Each field is a form field of the shared grid, without a box of its own.
    expect(commandTimeout.closest("[data-form-field]")).not.toBeNull();
    expect(runtimeSection?.querySelector("[data-inset]")).toBeNull();
  });

  it("says the terminal job retention also bounds the jobs AI ops receipts link to", () => {
    render(<SettingsClient visibleSectionIds={["retention"]} settings={{}} />);

    expect(screen.getByLabelText("失败、取消及 AI 运维回执作业保留（天）")).toHaveValue(30);
    expect(screen.getByText(/AI 运维回执所关联、已完成的告警评估作业的保留天数/)).toBeInTheDocument();
    expect(screen.getByText(/已失败\/已取消作业和 AI 运维回执所关联作业的保留天数/)).toBeInTheDocument();
  });

  it("surfaces SSH terminal settings via the new idle-timeout dropdown in the admin Settings UX", () => {
    render(<SettingsClient visibleSectionIds={["runtime", "jobs"]} settings={{}} />);

    // The WS heartbeat stays as a numeric input; the SSH idle timeout is now a select.
    expect(screen.getByLabelText("SSH WebSocket 心跳间隔（毫秒，需重启）")).toHaveValue(25000);
    const idleSelect = screen.getByLabelText("SSH 空闲超时") as HTMLSelectElement;
    expect(idleSelect.tagName).toBe("SELECT");
    expect(idleSelect.value).toBe("0");
    expect(screen.getByText(/SSH 终端连接保活参数需要重启对应服务后生效/)).toBeInTheDocument();
    expect(screen.getByText(/只要浏览器页面还开着、网络和目标 SSH 仍可用，系统不会因为空闲主动断开/)).toBeInTheDocument();
  });

  it("surfaces Operation Tasks and AI list limits as immediately applied runtime settings", () => {
    render(<SettingsClient visibleSectionIds={["runtime", "jobs"]} settings={{}} />);

    expect(screen.getByLabelText("任务中心列表上限（条）")).toHaveValue(100);
    expect(screen.getByLabelText("AI 提供商列表上限（条）")).toHaveValue(100);
    expect(screen.getByLabelText("AI 对话列表上限（条）")).toHaveValue(200);
    expect(screen.getByText(/任务中心和 AI 列表上限相关项会立即生效/)).toBeInTheDocument();
  });

  it("surfaces runtime setting sources, active values, apply locations, and restart boundaries", () => {
    render(<SettingsClient visibleSectionIds={["runtime", "jobs"]} settings={{}} runtimeSettings={[{
      key: "runtime.commandReconcileIntervalMs",
      unit: "ms",
      env: "COMMAND_RECONCILE_INTERVAL_MS",
      value: 45000,
      defaultValue: 60000,
      min: 5000,
      max: 3600000,
      source: "environment",
      applies: "settingsClient.runtime.applies.scanTimer",
      requiresRestart: true,
    }]} />);

    expect(screen.getByText(/当前运行值来自数据库设置、环境变量或系统默认值/)).toBeInTheDocument();
    // Under the hint: the range with when a change applies, then the source with its variable.
    const lines = screen.getByText("COMMAND_RECONCILE_INTERVAL_MS").closest("p")!;
    expect(lines).toHaveTextContent("5000–3600000 毫秒 · 重启服务后按新间隔安排后台扫描");
    expect(lines).toHaveTextContent("环境变量 · COMMAND_RECONCILE_INTERVAL_MS");
    // The field shows the default (60000); the process runs 45000, so that is said too.
    expect(lines).toHaveTextContent("当前运行值：45000 毫秒");
    expect(lines).toHaveTextContent("保存后需重启对应服务才会改变已启动进程。");
  });

  it("says who changed a section last, and when, at the left of its footer", () => {
    render(<SettingsClient visibleSectionIds={["runtime", "jobs", "smtp", "telegram"]} settings={{ "smtp.enabled": "true" }} settingUpdateMetadata={{
      "runtime.commandExecutionTimeoutMs": {
        updatedAt: new Date("2026-06-02T03:04:05Z"),
        actorId: "u1",
        actorName: "Alice Admin",
      },
      "smtp.enabled": {
        updatedAt: new Date("2026-06-01T03:04:05Z"),
        actorId: "u2",
        actorName: "Ops User",
      },
    }} />);

    const footer = (id: string) => document.getElementById(id)!.querySelector("[data-card-footer]");
    expect(footer("runtime")).toHaveTextContent(`最近修改：${formatDateTime(new Date("2026-06-02T03:04:05Z"), "zh")} · Alice Admin`);
    expect(footer("smtp")).toHaveTextContent(`最近修改：${formatDateTime(new Date("2026-06-01T03:04:05Z"), "zh")} · Ops User`);
    // Nothing when a section has no record.
    expect(footer("jobs")).not.toHaveTextContent("最近修改");
  });

  it("writes the time of the last change the way the page's language does", () => {
    // The date went through the formatter without the language, which then wrote it the Chinese way on the
    // English page as well.
    const updatedAt = new Date("2026-06-02T03:04:05Z");
    renderWithLocale(<SettingsClient visibleSectionIds={["smtp", "telegram", "alerts"]} settings={{}} settingUpdateMetadata={{
      "alerts.pushApprovals": { updatedAt, actorId: "u2", actorName: "Ops User" },
    }} />, { locale: "en" });
    expect(formatDateTime(updatedAt, "en")).not.toBe(formatDateTime(updatedAt, "zh"));
    expect(document.getElementById("alerts")).toHaveTextContent(formatDateTime(updatedAt, "en"));
  });

  it("shows a channel that is off as its header alone, and its stored values once it is switched on", async () => {
    const user = userEvent.setup();

    render(<SettingsClient visibleSectionIds={["smtp", "telegram", "alerts"]} settings={{ "smtp.enabled": "false", "smtp.host": "smtp.example.com", "smtp.port": "587" }} />);

    const smtp = within(document.getElementById("smtp")!);
    expect(smtp.getByText(/SMTP 未启用，连接参数会保留但不会被用于发送邮件/)).toBeInTheDocument();
    expect(smtp.queryByLabelText("SMTP 服务器")).not.toBeInTheDocument();
    expect(smtp.queryByRole("button", { name: "保存" })).not.toBeInTheDocument();
    expect(screen.queryByText("启用 SMTP 后可编辑")).not.toBeInTheDocument();

    await user.click(smtp.getByRole("switch", { name: "启用 SMTP" }));

    expect(smtp.getByText("SMTP 已启用，告警规则选择 email 渠道时会发送到下方收件人。")).toBeInTheDocument();
    expect(smtp.getByLabelText("SMTP 服务器")).toHaveValue("smtp.example.com");
    expect(smtp.getByLabelText("SMTP 服务器")).toBeEnabled();
    expect(smtp.getByLabelText("告警收件人")).toBeEnabled();
  });

  it("saves a channel switched off and sends nothing of what it stores", async () => {
    const user = userEvent.setup();
    vi.mocked(api.patch).mockResolvedValueOnce({ success: true });
    render(<SettingsClient visibleSectionIds={["smtp"]} settings={{ "smtp.enabled": "true", "smtp.host": "smtp.example.com", "smtp.port": "587", "smtp.from": "ops@example.com" }} />);
    const smtp = within(document.getElementById("smtp")!);

    await user.click(smtp.getByRole("switch", { name: "启用 SMTP" }));
    // Off: the fields go, Save stays while the change waits.
    expect(smtp.queryByLabelText("SMTP 服务器")).not.toBeInTheDocument();
    await user.click(smtp.getByRole("button", { name: "保存" }));

    await waitFor(() => expect(api.patch).toHaveBeenCalledWith("/api/settings", { "smtp.enabled": "false" }));
    await waitFor(() => expect(smtp.queryByRole("button", { name: "保存" })).not.toBeInTheDocument());
    // Switched on again, the card still holds what was stored.
    await user.click(smtp.getByRole("switch", { name: "启用 SMTP" }));
    expect(smtp.getByLabelText("SMTP 服务器")).toHaveValue("smtp.example.com");
  });

  it("switches a channel off whatever half-typed value it holds, and does not save that value", async () => {
    const user = userEvent.setup();
    vi.mocked(api.patch).mockResolvedValueOnce({ success: true });
    render(<SettingsClient visibleSectionIds={["smtp"]} settings={{ "smtp.enabled": "true", "smtp.host": "smtp.example.com", "smtp.port": "587", "smtp.from": "ops@example.com" }} />);
    const smtp = within(document.getElementById("smtp")!);
    fireEvent.change(smtp.getByLabelText("发件人地址"), { target: { value: "bad" } });
    fireEvent.change(smtp.getByLabelText("SMTP 服务器"), { target: { value: "mail.example.com" } });
    await user.click(smtp.getByRole("button", { name: "保存" }));
    expect(smtp.getByLabelText("发件人地址")).toHaveAttribute("aria-invalid", "true");
    expect(api.patch).not.toHaveBeenCalled();

    await user.click(smtp.getByRole("switch", { name: "启用 SMTP" }));
    expect(smtp.queryByText("有 1 项填写有误，请修正后再保存")).not.toBeInTheDocument();
    await user.click(smtp.getByRole("button", { name: "保存" }));

    await waitFor(() => expect(api.patch).toHaveBeenCalledWith("/api/settings", { "smtp.enabled": "false", "smtp.host": "mail.example.com" }));
    await user.click(smtp.getByRole("switch", { name: "启用 SMTP" }));
    expect(smtp.getByLabelText("发件人地址")).toHaveValue("ops@example.com");
    expect(smtp.getByLabelText("SMTP 服务器")).toHaveValue("mail.example.com");
  });

  it("validates runtime number bounds before saving", async () => {
    const user = userEvent.setup();
    vi.mocked(api.patch).mockResolvedValueOnce({ success: true });

    render(<SettingsClient visibleSectionIds={["runtime", "jobs"]} settings={{ "runtime.commandExecutionTimeoutMs": "1", "runtime.commandOutputLimitBytes": "262144", "runtime.commandStaleRunningAfterMs": "600000", "runtime.commandExecutionHeartbeatMs": "60000", "runtime.commandReconcileIntervalMs": "60000", "runtime.sftpSyncDirectoryTimeoutMs": "60000", "runtime.sshWsHeartbeatIntervalMs": "25000", "runtime.sshIdleTimeoutSec": "600", "runtime.operationTaskListLimit": "100", "runtime.aiProviderListLimit": "100", "runtime.aiConversationListLimit": "200" }} />);
    fireEvent.change(screen.getByLabelText("命令输出保留上限（字节）"), { target: { value: "300000" } });
    await user.click(within(document.getElementById("runtime")!).getByRole("button", { name: "保存" }));

    expect(screen.getByText("命令执行超时（毫秒） 必须在 5000 到 3600000 之间")).toBeInTheDocument();
    expect(api.patch).not.toHaveBeenCalled();
  });
  describe("what a save says, and where", () => {
    const section = (id: string) => within(document.getElementById(id)!);

    it("marks the field that is wrong and says so next to the Save button that was pressed", async () => {
      // Every refusal went to one notice above the whole list: with a section further down open, pressing
      // Save changed nothing on screen.
      const user = userEvent.setup();
      render(<SettingsClient visibleSectionIds={["platform", "dashboard"]} settings={{ "platform.name": "旧名称", "platform.logo": "ftp://example.com/logo.png" }} />);
      fireEvent.change(screen.getByLabelText("平台名称"), { target: { value: "新名称" } });
      await user.click(section("platform").getByRole("button", { name: "保存" }));

      const logo = screen.getByLabelText("Logo URL");
      expect(logo).toHaveAttribute("aria-invalid", "true");
      expect(logo).toHaveAccessibleDescription(expect.stringContaining("Logo URL 只支持 http(s) 或站内路径"));
      expect(section("platform").getByText("有 1 项填写有误，请修正后再保存")).toBeInTheDocument();
      expect(screen.getAllByRole("alert").every((alert) => document.getElementById("platform")!.contains(alert))).toBe(true);
      expect(api.patch).not.toHaveBeenCalled();

      // Corrected: the mark goes as the field is edited.
      await user.clear(logo);
      expect(logo).not.toHaveAttribute("aria-invalid");
      expect(screen.queryByText("Logo URL 只支持 http(s) 或站内路径")).not.toBeInTheDocument();
      expect(screen.queryByText("有 1 项填写有误，请修正后再保存")).not.toBeInTheDocument();
    });

    it("shows the server's refusal in the section that was saved", async () => {
      const user = userEvent.setup();
      vi.mocked(api.patch).mockRejectedValueOnce(new Error("权限不足"));
      render(<SettingsClient visibleSectionIds={["platform", "password"]} settings={{ "platform.name": "旧名称", "platform.logo": "", "session.timeout": "3600", "password.minLength": "12" }} />);
      await user.click(section("password").getAllByRole("switch")[0]!);
      await user.click(section("password").getByRole("button", { name: "保存" }));

      const refusal = await section("password").findByText("权限不足");
      expect(refusal.closest('[role="alert"]')).not.toBeNull();
      expect(refusal.closest('[data-component="save-button-with-diff"]')).not.toBeNull();
      expect(screen.getAllByText("权限不足")).toHaveLength(1);
    });

    it("confirms a save with a toast and shows which section is being saved", async () => {
      const user = userEvent.setup();
      let finish: (value: unknown) => void = () => {};
      vi.mocked(api.patch).mockImplementationOnce(() => new Promise((resolve) => { finish = resolve; }));
      render(<SettingsClient visibleSectionIds={["platform", "runtime"]} settings={{ "platform.name": "旧名称", "platform.logo": "", "runtime.commandExecutionTimeoutMs": "60000" }} />);
      fireEvent.change(screen.getByLabelText("平台名称"), { target: { value: "更新" } });
      // An edit waits in the runtime section too: its Save is enabled, except while another section saves.
      fireEvent.change(screen.getByLabelText("命令执行超时（毫秒）"), { target: { value: "70000" } });
      await user.click(section("platform").getByRole("button", { name: "保存" }));

      // Only the pressed button says so; the others wait.
      expect(await section("platform").findByRole("button", { name: "保存中…" })).toBeDisabled();
      expect(section("runtime").getByRole("button", { name: "保存" })).toBeDisabled();

      finish({ success: true });
      const said = await screen.findByText(/设置已保存 — 平台信息已保存/);
      // A toast, outside the list: it is in view wherever the section is.
      expect(said.closest('[role="status"]')).not.toBeNull();
      expect(document.getElementById("platform")!.contains(said)).toBe(false);
      expect(section("runtime").getByRole("button", { name: "保存" })).toBeEnabled();
    });
  });
});
