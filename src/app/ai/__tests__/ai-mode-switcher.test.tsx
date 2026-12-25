import { fireEvent, screen } from "@testing-library/react";
import { describe, expect, it, vi } from "vitest";

import { renderWithI18n as render } from "@/lib/i18n/__tests__/test-helpers";
import { type AiCapabilities, DEFAULT_AI_CAPABILITIES, resolveEffectiveMode } from "../ai-automation-mode";
import { AiChatHeader } from "../ai-chat-header";
import { AiFullAutoDialog } from "../ai-full-auto-dialog";
import { AiModeSwitcher } from "../ai-mode-switcher";
import type { ConvItem } from "../ai-types";
import type { AutomationModeController } from "../hooks/use-automation-mode";

const allModes: AiCapabilities = {
  ...DEFAULT_AI_CAPABILITIES,
  canAuto: true,
  canFullAuto: true,
  canExecute: true,
  aiMaxAutomationMode: "full_auto",
  aiCommandPolicy: "high_risk",
};
const NOW = Date.parse("2026-11-28T10:00:00.000Z");

function renderSwitcher(caps: AiCapabilities, requested: ConvItem["automationMode"] = "ASSISTED", options: { hostingEnabled?: boolean; expiresAt?: string | null } = {}) {
  const onRequestMode = vi.fn();
  const effective = resolveEffectiveMode({ requested, expiresAt: options.expiresAt ?? null, caps, now: NOW });
  render(
    <AiModeSwitcher
      capabilities={caps}
      requested={requested ?? "ASSISTED"}
      effective={effective}
      hostingEnabled={options.hostingEnabled ?? true}
      onRequestMode={onRequestMode}
    />,
  );
  return { onRequestMode };
}

describe("AiModeSwitcher", () => {
  it("offers three tiers and marks the chosen one", () => {
    const { onRequestMode } = renderSwitcher(allModes, "AUTO");
    const group = screen.getByRole("group", { name: "AI 工作模式" });
    const buttons = Array.from(group.querySelectorAll("button"));
    expect(buttons.map((button) => button.textContent)).toEqual(["手动", "自动", "全自动"]);
    expect(screen.getByRole("button", { name: "自动" })).toHaveAttribute("aria-pressed", "true");
    fireEvent.click(screen.getByRole("button", { name: "全自动" }));
    expect(onRequestMode).toHaveBeenCalledWith("FULL_AUTO");
    // The hint says what the mode in effect does.
    expect(screen.getByText(/日常操作自动执行.*先试跑一台.*没有倒计时/)).toBeInTheDocument();
  });

  it("lets a phone user read all three modes before granting anything", () => {
    const { onRequestMode } = renderSwitcher(allModes);
    fireEvent.click(screen.getByRole("button", { name: "模式说明" }));
    const hints = document.querySelector("[data-mode-hint]");
    expect(hints).toHaveTextContent(/由你确认后才执行/);
    expect(hints).toHaveTextContent(/没有倒计时/);
    expect(hints).toHaveTextContent(/有效期内.*高风险命令/);
    expect(hints).toHaveTextContent(/未固定.*任意服务器/);
    expect(onRequestMode).not.toHaveBeenCalled();
  });

  it("keeps modes beyond the account's permissions visible, locked, with the reason", () => {
    renderSwitcher({ ...allModes, canAuto: false, canFullAuto: false });
    const auto = screen.getByRole("button", { name: "自动（不可用）" });
    expect(auto).toHaveAttribute("aria-disabled", "true");
    expect(auto).toHaveAttribute("title", "你的账号缺少此模式所需的权限：ai:action:auto + command:execute。");
    fireEvent.focus(auto);
    expect(screen.getByText("你的账号缺少此模式所需的权限：ai:action:auto + command:execute。", { selector: "p" })).toBeInTheDocument();
  });

  it("names the platform ceiling as the reason a mode is locked", () => {
    renderSwitcher({ ...allModes, aiMaxAutomationMode: "auto" });
    expect(screen.getByRole("button", { name: "全自动（不可用）" })).toHaveAttribute("title", "平台允许的最高模式是“自动”，暂时不能选择此模式。");
    expect(screen.getByRole("button", { name: "自动" })).not.toHaveAttribute("aria-disabled");
  });

  it("locks new Full auto grants without downgrading a running grant or locking Manual and Auto", () => {
    renderSwitcher({ ...allModes, maxFullAutoTtlMinutes: null }, "FULL_AUTO", { expiresAt: "2026-11-28T11:00:00Z" });
    const full = screen.getByRole("button", { name: "全自动（不可用）" });
    expect(full).toHaveAttribute("aria-pressed", "true");
    expect(full).toHaveAttribute("aria-disabled", "true");
    expect(full).toHaveAttribute("title", "策略读取失败：按最严格处理");
    expect(screen.getByRole("button", { name: "手动" })).not.toHaveAttribute("aria-disabled");
    expect(screen.getByRole("button", { name: "自动" })).not.toHaveAttribute("aria-disabled");
    expect(document.querySelector("[data-effective-mode]")).toBeNull();
  });

  it("shows the mode in effect when the chosen one is downgraded", () => {
    renderSwitcher({ ...allModes, aiMaxAutomationMode: "confirm" }, "AUTO");
    expect(screen.getByText("实际生效：手动（受平台上限限制）")).toBeInTheDocument();
  });

  it("says so when the Full auto window ended", () => {
    renderSwitcher(allModes, "FULL_AUTO", { expiresAt: "2026-11-28T09:00:00.000Z" });
    expect(screen.getByText("实际生效：手动（全自动时限已到）")).toBeInTheDocument();
  });

  it("selects nothing and explains itself while the server tools are off", () => {
    renderSwitcher(allModes, "ASSISTED", { hostingEnabled: false });
    expect(screen.getByRole("group", { name: "AI 工作模式" }).querySelectorAll('[aria-pressed="true"]')).toHaveLength(0);
    expect(screen.getByText("服务器工具尚未开启。选择一个模式，即可让 AI 在服务器上工作。")).toBeInTheDocument();
  });

  it("warns that automatic modes still ask when the platform requires approval for every AI command", () => {
    renderSwitcher({ ...allModes, aiCommandPolicy: "always" }, "AUTO");
    expect(screen.getByText("平台要求 AI 的每条命令都经过审批，所以自动和全自动模式也会先询问你。")).toBeInTheDocument();
  });
});

describe("AiFullAutoDialog", () => {
  it("offers the windows the platform allows and confirms the chosen one", () => {
    const onConfirm = vi.fn();
    const onCancel = vi.fn();
    render(
      <AiFullAutoDialog open busy={false} maxTtlMinutes={240} defaultTtlMinutes={240} allowCritical={false} pinnedServerNames={["主节点", "备用节点"]} onCancel={onCancel} onConfirm={onConfirm} />,
    );
    const dialog = screen.getByRole("alertdialog", { name: "开启全自动模式？" });
    expect(dialog).toHaveTextContent("严重命令仍需你确认，黑名单命令永远不会自动执行。");
    expect(dialog).toHaveTextContent("仅在以下固定服务器上自动执行：主节点、备用节点。");
    const durations = screen.getByRole("group", { name: "有效期" });
    expect(Array.from(durations.querySelectorAll("button")).map((button) => button.textContent)).toEqual(["30 分钟", "2 小时", "4 小时"]);
    expect(screen.getByRole("button", { name: "4 小时" })).toHaveAttribute("aria-pressed", "true");
    fireEvent.click(screen.getByRole("button", { name: "2 小时" }));
    fireEvent.click(screen.getByRole("button", { name: "开启 2 小时" }));
    expect(onConfirm).toHaveBeenCalledWith(120);
    fireEvent.click(screen.getByRole("button", { name: "取消" }));
    expect(onCancel).toHaveBeenCalled();
  });

  it("drops a selected week if refreshed capabilities shorten an open renewal dialog", () => {
    const onConfirm = vi.fn();
    const dialog = (max: number) => <AiFullAutoDialog open renewing busy={false} maxTtlMinutes={max} defaultTtlMinutes={Math.min(240, max)} allowCritical={false} pinnedServerNames={[]} onCancel={vi.fn()} onConfirm={onConfirm} />;
    const { rerender } = render(dialog(10_080));
    fireEvent.click(screen.getByRole("button", { name: "7 天" }));
    rerender(dialog(30));
    expect(screen.queryByRole("button", { name: "7 天" })).not.toBeInTheDocument();
    expect(screen.getByRole("button", { name: "30 分钟" })).toHaveAttribute("aria-pressed", "true");
    fireEvent.click(screen.getByRole("button", { name: "开启 30 分钟" }));
    expect(onConfirm).toHaveBeenCalledWith(30);
  });

  it("warns when no server is pinned", () => {
    render(<AiFullAutoDialog open busy={false} maxTtlMinutes={60} defaultTtlMinutes={30} allowCritical pinnedServerNames={[]} onCancel={vi.fn()} onConfirm={vi.fn()} />);
    expect(screen.getByText(/未固定服务器.*新增.*新获授权/)).toBeInTheDocument();
    expect(screen.getByText("平台允许全自动执行严重命令，黑名单命令永远不会自动执行。")).toBeInTheDocument();
    expect(screen.getByRole("button", { name: "30 分钟" })).toHaveAttribute("aria-pressed", "true");
  });
});

describe("AiChatHeader working mode status", () => {
  const conversation: ConvItem = {
    id: "conv-1", title: "排障", providerId: "p", model: "gpt-4o", systemPrompt: null, temperature: 0.7, maxTokens: 4096,
    topP: 1, frequencyPenalty: 0, presencePenalty: 0, enableVision: false, hostingEnabled: true, automationMode: "FULL_AUTO",
    createdBy: "u", createdAt: "2026-11-01T00:00:00.000Z", updatedAt: "2026-11-01T00:00:00.000Z", provider: null,
  };
  const controller = (expiresAt: string, overrides: Partial<AutomationModeController> = {}): AutomationModeController => ({
    requested: "FULL_AUTO",
    effective: resolveEffectiveMode({ requested: "FULL_AUTO", expiresAt, caps: allModes, now: NOW }),
    hostingEnabled: true,
    busy: false,
    fullAutoDialogOpen: false,
    requestMode: vi.fn(),
    confirmFullAuto: vi.fn(),
    closeFullAutoDialog: vi.fn(),
    dropToConfirm: vi.fn(),
    fullAutoLockMessage: null,
    ...overrides,
  });
  const renderHeader = (automation: AutomationModeController) => render(
    <AiChatHeader
      activeConv={conversation}
      activeProvider={null}
      currentModelCaps={{ vision: false, document: false, video: false, audio: false }}
      onToggleSidebar={vi.fn()}
      onToggleSettings={vi.fn()}
      onClearMessages={vi.fn()}
      onRenameConv={vi.fn()}
      onExportConv={vi.fn()}
      automation={automation}
    />,
  );

  it("ticks the time left and drops back to Manual in one click", () => {
    const automation = controller("2026-11-28T10:12:34.000Z");
    renderHeader(automation);
    expect(screen.getByRole("timer", { name: "全自动模式还剩 12:34" })).toHaveTextContent("全自动 · 剩余 12:34");
    fireEvent.click(screen.getByRole("button", { name: "退回手动" }));
    expect(automation.dropToConfirm).toHaveBeenCalledOnce();
  });

  it.each(["2026-11-28T10:12:34Z", "2026-11-28T09:59:00Z"])("disables renewal of an existing window ending at %s when the limit is unavailable", expiresAt => {
    const automation = controller(expiresAt, { fullAutoLockMessage: "策略读取失败：按最严格处理" });
    renderHeader(automation);
    const renew = screen.getByTitle("策略读取失败：按最严格处理");
    expect(renew).toBeDisabled();
    fireEvent.click(renew);
    expect(automation.requestMode).not.toHaveBeenCalled();
    if (automation.effective.remainingMs !== null) {
      expect(screen.getByRole("timer")).toHaveTextContent("12:34");
      expect(screen.getByRole("button", { name: "退回手动" })).toBeEnabled();
    } else expect(screen.getByText("全自动已到期，AI 会重新在每项变更前询问你。")).toBeInTheDocument();
  });

  it("says the window ended and offers to turn it on again", () => {
    const automation = controller("2026-11-28T09:59:00.000Z");
    renderHeader(automation);
    expect(screen.queryByRole("timer")).not.toBeInTheDocument();
    expect(screen.getByText("全自动已到期，AI 会重新在每项变更前询问你。")).toBeInTheDocument();
    fireEvent.click(screen.getByRole("button", { name: "重新开启" }));
    expect(automation.requestMode).toHaveBeenCalledWith("FULL_AUTO");
  });
});
