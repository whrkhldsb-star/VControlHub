import fs from "node:fs";
import path from "node:path";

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

    render(<SettingsClient visibleSectionIds={["platform", "dashboard"]} settings={{ "platform.name": "旧名称", "platform.logo": "" }} canManage />);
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

    render(<><SettingsClient visibleSectionIds={["platform", "dashboard"]} settings={{ "platform.name": "旧名称", "platform.logo": "" }} canManage /><a href="/servers">前往节点</a></>);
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
    const view = render(<SettingsClient visibleSectionIds={["platform", "dashboard"]} settings={{ "platform.name": "旧名称", "platform.logo": "" }} canManage />);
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
    render(<><SettingsClient visibleSectionIds={["platform", "dashboard"]} settings={{ "platform.name": "旧名称", "platform.logo": "" }} canManage /><a href="/servers">前往节点</a></>);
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
      render(<SettingsClient visibleSectionIds={["platform", "dashboard"]} settings={{ "platform.name": "旧名称", "platform.logo": "" }} canManage />);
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
        <SettingsClient visibleSectionIds={["platform", "dashboard"]} settings={{ "platform.name": "旧名称", "platform.logo": "" }} canManage />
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

    render(<SettingsClient visibleSectionIds={["platform", "dashboard"]} settings={{ "platform.name": "旧名称", "platform.logo": "ftp://example.com/logo.png" }} canManage />);
    // Save is enabled once something in the section changed; every field of it is checked then.
    fireEvent.change(screen.getByLabelText("平台名称"), { target: { value: "新名称" } });
    await user.click(screen.getAllByRole("button", { name: "保存" })[0]!);

    expect(screen.getByText("Logo URL 只支持 http(s) 或站内路径")).toBeInTheDocument();
    expect(api.patch).not.toHaveBeenCalled();
  });

  it("shows API errors instead of falsely reporting success", async () => {
    const user = userEvent.setup();
    vi.mocked(api.patch).mockRejectedValueOnce(new Error("权限不足"));

    render(<SettingsClient visibleSectionIds={["platform", "dashboard"]} settings={{ "platform.name": "旧名称", "platform.logo": "" }} canManage />);
    fireEvent.change(screen.getByLabelText("平台名称"), { target: { value: "更新" } });
    await user.click(screen.getAllByRole("button", { name: "保存" })[0]!);

    expect(await screen.findByText("权限不足")).toBeInTheDocument();
    expect(screen.queryByText(/设置已保存/)).not.toBeInTheDocument();
  });

  it("persists edited runtime settings through the settings API", async () => {
    const user = userEvent.setup();
    vi.mocked(api.patch).mockResolvedValueOnce({ success: true });

    render(<SettingsClient visibleSectionIds={["runtime", "jobs"]} settings={{ "runtime.commandExecutionTimeoutMs": "300000", "runtime.commandOutputLimitBytes": "262144", "runtime.commandStaleRunningAfterMs": "600000", "runtime.commandExecutionHeartbeatMs": "60000", "runtime.commandReconcileIntervalMs": "60000", "runtime.sftpSyncDirectoryTimeoutMs": "60000", "runtime.sshWsHeartbeatIntervalMs": "25000", "runtime.sshIdleTimeoutSec": "600", "runtime.operationTaskListLimit": "100", "runtime.aiProviderListLimit": "100", "runtime.aiConversationListLimit": "200" }} canManage />);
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
      key, label: key, unit: "", env: "X", value, defaultValue: value, min: 1, max: 10_000_000, source, sourceLabel: source, applies: "", requiresRestart: false,
    });
    render(<SettingsClient visibleSectionIds={["runtime", "jobs"]} settings={values} canManage runtimeSettings={[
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
    render(<SettingsClient visibleSectionIds={["runtime", "jobs"]} settings={{}} canManage />);

    const runtimeSection = screen.getByRole("heading", { name: /运行参数/ }).closest("section");
    expect(runtimeSection).toHaveAttribute("id", "runtime");
    expect(runtimeSection?.querySelector(".md\\:grid-cols-2")).not.toBeNull();

    const commandTimeout = screen.getByLabelText("命令执行超时（毫秒）");
    const fieldCard = commandTimeout.parentElement;
    // Each field sits in its own well (the shared [data-inset] surface).
    expect(fieldCard).toHaveAttribute("data-inset");
  });

  it("says the terminal job retention also bounds the jobs AI ops receipts link to", () => {
    render(<SettingsClient visibleSectionIds={["retention"]} settings={{}} canManage />);

    expect(screen.getByLabelText("失败、取消及 AI 运维回执作业保留（天）")).toHaveValue(30);
    expect(screen.getByText(/AI 运维回执所关联、已完成的告警评估作业的保留天数/)).toBeInTheDocument();
    expect(screen.getByText(/已失败\/已取消作业和 AI 运维回执所关联作业的保留天数/)).toBeInTheDocument();
  });

  it("surfaces SSH terminal settings via the new idle-timeout dropdown in the admin Settings UX", () => {
    render(<SettingsClient visibleSectionIds={["runtime", "jobs"]} settings={{}} canManage />);

    // The WS heartbeat stays as a numeric input; the SSH idle timeout is now a select.
    expect(screen.getByLabelText("SSH WebSocket 心跳间隔（毫秒，需重启）")).toHaveValue(25000);
    const idleSelect = screen.getByLabelText("SSH 空闲超时") as HTMLSelectElement;
    expect(idleSelect.tagName).toBe("SELECT");
    expect(idleSelect.value).toBe("0");
    expect(screen.getByText(/SSH 终端连接保活参数需要重启对应服务后生效/)).toBeInTheDocument();
    expect(screen.getByText(/只要浏览器页面还开着、网络和目标 SSH 仍可用，系统不会因为空闲主动断开/)).toBeInTheDocument();
  });

  it("surfaces Operation Tasks and AI list limits as immediately applied runtime settings", () => {
    render(<SettingsClient visibleSectionIds={["runtime", "jobs"]} settings={{}} canManage />);

    expect(screen.getByLabelText("任务中心列表上限（条）")).toHaveValue(100);
    expect(screen.getByLabelText("AI 提供商列表上限（条）")).toHaveValue(100);
    expect(screen.getByLabelText("AI 对话列表上限（条）")).toHaveValue(200);
    expect(screen.getByText(/任务中心和 AI 列表上限相关项会立即生效/)).toBeInTheDocument();
  });

  it("surfaces runtime setting sources, active values, apply locations, and restart boundaries", () => {
    render(<SettingsClient visibleSectionIds={["runtime", "jobs"]} settings={{}} canManage runtimeSettings={[{
      key: "runtime.commandReconcileIntervalMs",
      label: "命令维护扫描间隔",
      unit: "毫秒",
      env: "COMMAND_RECONCILE_INTERVAL_MS",
      value: 45000,
      defaultValue: 60000,
      min: 5000,
      max: 3600000,
      source: "environment",
      sourceLabel: "环境变量",
      applies: "需要重启服务后重新安排后台扫描定时器",
      requiresRestart: true,
    }]} />);

    expect(screen.getByText(/当前运行值来自数据库设置、环境变量或系统默认值/)).toBeInTheDocument();
    expect(screen.getByText(/当前运行值：/)).toBeInTheDocument();
    expect(screen.getByText("45000")).toBeInTheDocument();
    expect(screen.getByText(/来源：环境变量/)).toBeInTheDocument();
    expect(screen.getByText(/COMMAND_RECONCILE_INTERVAL_MS/)).toBeInTheDocument();
    expect(screen.getAllByText(/需重启对应服务/).length).toBeGreaterThan(0);
  });

  it("surfaces latest setting update audit metadata per high-risk section", () => {
    render(<SettingsClient settings={{}} canManage settingUpdateMetadata={{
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

    expect(screen.getAllByText("最近修改").length).toBeGreaterThanOrEqual(4);
    expect(screen.getByText("修改人：Alice Admin")).toBeInTheDocument();
    expect(screen.getByText("修改人：Ops User")).toBeInTheDocument();
    expect(screen.getAllByText("修改人：暂无审计记录").length).toBeGreaterThanOrEqual(1);
  });

  it("writes the time of the last change the way the page's language does", () => {
    // The date went through the formatter without the language, which then wrote it the Chinese way on the
    // English page as well.
    const updatedAt = new Date("2026-06-02T03:04:05Z");
    renderWithLocale(<SettingsClient visibleSectionIds={["smtp", "telegram", "alerts"]} settings={{}} canManage settingUpdateMetadata={{
      "smtp.enabled": { updatedAt, actorId: "u2", actorName: "Ops User" },
    }} />, { locale: "en" });
    expect(formatDateTime(updatedAt, "en")).not.toBe(formatDateTime(updatedAt, "zh"));
    expect(document.getElementById("smtp")).toHaveTextContent(formatDateTime(updatedAt, "en"));
  });

  it("keeps Settings light-theme form label overrides in the CSS compatibility layer", () => {
    const css = fs.readFileSync(path.join(process.cwd(), "src/app/globals.css"), "utf8");

    // Verify CSS variables exist (no longer using Q-layer fallbacks)
    expect(css).toContain("--text-primary");
    expect(css).toContain("--surface");
    expect(css).toContain("--border");
  });
  it("makes disabled SMTP fields visually and behaviorally inactive until SMTP is enabled", async () => {
    const user = userEvent.setup();

    render(<SettingsClient visibleSectionIds={["smtp", "telegram", "alerts"]} settings={{ "smtp.enabled": "false", "smtp.host": "smtp.example.com", "smtp.port": "587" }} canManage />);

    expect(screen.getByText(/SMTP 未启用，连接参数会保留但不会被用于发送邮件/)).toBeInTheDocument();
    const smtpHost = screen.getByLabelText("SMTP 服务器");
    expect(smtpHost).toBeDisabled();
    expect(smtpHost.parentElement).toHaveClass("opacity-70");
    expect(screen.getAllByText("启用 SMTP 后可编辑").length).toBeGreaterThan(0);

    await user.click(screen.getByRole("switch", { name: "启用 SMTP" }));

    expect(screen.getByText("SMTP 已启用，告警规则选择 email 渠道时会发送到下方收件人。")).toBeInTheDocument();
    expect(screen.getByLabelText("SMTP 服务器")).toBeEnabled();
    expect(screen.getByLabelText("告警收件人")).toBeEnabled();
  });

  it("validates runtime number bounds before saving", async () => {
    const user = userEvent.setup();
    vi.mocked(api.patch).mockResolvedValueOnce({ success: true });

    render(<SettingsClient visibleSectionIds={["runtime", "jobs"]} settings={{ "runtime.commandExecutionTimeoutMs": "1", "runtime.commandOutputLimitBytes": "262144", "runtime.commandStaleRunningAfterMs": "600000", "runtime.commandExecutionHeartbeatMs": "60000", "runtime.commandReconcileIntervalMs": "60000", "runtime.sftpSyncDirectoryTimeoutMs": "60000", "runtime.sshWsHeartbeatIntervalMs": "25000", "runtime.sshIdleTimeoutSec": "600", "runtime.operationTaskListLimit": "100", "runtime.aiProviderListLimit": "100", "runtime.aiConversationListLimit": "200" }} canManage />);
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
      render(<SettingsClient visibleSectionIds={["platform", "dashboard"]} settings={{ "platform.name": "旧名称", "platform.logo": "ftp://example.com/logo.png" }} canManage />);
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
      render(<SettingsClient visibleSectionIds={["platform", "password"]} settings={{ "platform.name": "旧名称", "platform.logo": "", "session.timeout": "3600", "password.minLength": "12" }} canManage />);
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
      render(<SettingsClient visibleSectionIds={["platform", "runtime"]} settings={{ "platform.name": "旧名称", "platform.logo": "", "runtime.commandExecutionTimeoutMs": "60000" }} canManage />);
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

  it("hosts account two-factor controls in system settings", async () => {
    render(<SettingsClient settings={{}} canManage twoFactorEnabled={false} />);
    await act(vi.dynamicImportSettled);

    expect(screen.getByRole("heading", { name: /账户安全/ })).toBeInTheDocument();
    expect(screen.getByRole("heading", { name: /账户安全/ }).closest("section")).toHaveAttribute("id", "2fa");
    expect(screen.getByRole("heading", { name: /会话与安全/ }).closest("section")).toHaveAttribute("id", "password");
    expect(screen.getByRole("heading", { name: "两步验证（2FA）" })).toBeInTheDocument();
    expect(screen.getByRole("button", { name: "开启两步验证" })).toBeInTheDocument();
  });
});
