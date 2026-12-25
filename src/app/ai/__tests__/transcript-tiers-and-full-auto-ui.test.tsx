import { act, fireEvent, renderHook, screen, within } from "@testing-library/react";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";

import { renderWithI18n as render } from "@/lib/i18n/__tests__/test-helpers";
import { type AiCapabilities, DEFAULT_AI_CAPABILITIES, resolveEffectiveMode } from "../ai-automation-mode";
import { AiChatHeader } from "../ai-chat-header";
import { AiEmptyState } from "../ai-empty-state";
import { AiFullAutoDialog } from "../ai-full-auto-dialog";
import { AiMessageList } from "../ai-message-list";
import { AiModeCapBanner, AiModeSwitcher } from "../ai-mode-switcher";
import { AiPinnedServers } from "../ai-pinned-servers";
import { AiSettingsPanel } from "../ai-settings-panel";
import type { ConvItem, HostedAction, Message, ToolApprovalNeeded } from "../ai-types";
import { AUTO_CONTINUE_DELAY_MS, useAiContinuation } from "../hooks/use-ai-continuation";
import type { AutomationModeController } from "../hooks/use-automation-mode";
import type { TrackedAction } from "../hooks/use-hosted-action-tracker";

const everything: AiCapabilities = {
  ...DEFAULT_AI_CAPABILITIES,
  canAuto: true,
  canFullAuto: true,
  canExecute: true,
  canReadServers: true,
  canUseServerTools: true,
  aiMaxAutomationMode: "full_auto",
  aiCommandPolicy: "high_risk",
};
const NOW = Date.parse("2026-12-10T08:00:00.000Z");

const message = (overrides: Partial<Message>): Message => ({
  id: "m", conversationId: "c1", role: "assistant", content: "", reasoningContent: null, imageUrls: "[]",
  model: null, inputTokens: null, outputTokens: null, latencyMs: null, createdAt: "2026-12-10T06:00:00.000Z", ...overrides,
});
const approval = (overrides: Partial<ToolApprovalNeeded> = {}): ToolApprovalNeeded => ({
  toolCallId: "tc-1", actionId: "act-1", actionName: "Execute command", actionType: "execute_command", riskLevel: "high",
  effectiveRisk: "high", params: { serverId: "srv-1", command: "systemctl restart nginx" }, server: { name: "web-1", host: "10.0.0.1" },
  ...overrides,
});
const listProps = {
  pendingApprovals: [] as ToolApprovalNeeded[],
  approvalBusyById: {},
  onApproval: vi.fn(),
  currentModelCaps: {} as never,
  onDrop: vi.fn(),
  onDragOver: vi.fn(),
  streaming: false,
  streamContent: "",
  streamReasoning: "",
};

/** jsdom has no layout: give the transcript viewport a size, and a scrollTo that moves it. */
function measure(el: HTMLElement, size: { scrollHeight: number; clientHeight: number }) {
  Object.defineProperty(el, "scrollHeight", { configurable: true, get: () => size.scrollHeight });
  Object.defineProperty(el, "clientHeight", { configurable: true, get: () => size.clientHeight });
  const scrollTo = vi.fn(({ top }: { top: number }) => { el.scrollTop = top; });
  Object.defineProperty(el, "scrollTo", { configurable: true, value: scrollTo });
  return scrollTo;
}

describe("the transcript owns its scroll viewport", () => {
  it("follows new content at the bottom, stays put while the reader is further up, and offers to jump back", () => {
    const turns = [message({ id: "u1", role: "user", content: "check nginx" }), message({ id: "a1", content: "Looking." })];
    const view = render(<AiMessageList {...listProps} conversationKey="c1" messages={turns} streaming streamContent="Restarting" />);
    const viewport = document.querySelector("[data-ai-scroll]") as HTMLElement;
    expect(viewport.className).toMatch(/min-h-0 flex-1 overflow-y-auto overscroll-contain/);
    const size = { scrollHeight: 1000, clientHeight: 400 };
    const scrollTo = measure(viewport, size);

    // At the bottom: more streamed text is followed.
    viewport.scrollTop = 600;
    fireEvent.scroll(viewport);
    size.scrollHeight = 1200;
    view.rerender(<AiMessageList {...listProps} conversationKey="c1" messages={turns} streaming streamContent="Restarting nginx" />);
    expect(viewport.scrollTop).toBe(1200);
    expect(screen.queryByRole("button", { name: "跳到最新" })).not.toBeInTheDocument();

    // Reading further up: nothing moves, and the button appears.
    viewport.scrollTop = 100;
    fireEvent.scroll(viewport);
    size.scrollHeight = 1500;
    view.rerender(<AiMessageList {...listProps} conversationKey="c1" messages={turns} streaming streamContent="Restarting nginx, then checking" />);
    expect(viewport.scrollTop).toBe(100);
    fireEvent.click(screen.getByRole("button", { name: "跳到最新" }));
    expect(scrollTo).toHaveBeenCalledWith({ top: 1500, behavior: "smooth" });
    expect(viewport.scrollTop).toBe(1500);
  });

  it("goes to the end when the user sends a message, wherever they were reading", () => {
    const turns = [message({ id: "u1", role: "user", content: "check nginx" }), message({ id: "a1", content: "Done." })];
    const view = render(<AiMessageList {...listProps} conversationKey="c1" messages={turns} />);
    const viewport = document.querySelector("[data-ai-scroll]") as HTMLElement;
    const size = { scrollHeight: 2000, clientHeight: 400 };
    measure(viewport, size);
    viewport.scrollTop = 50;
    fireEvent.scroll(viewport);
    view.rerender(<AiMessageList {...listProps} conversationKey="c1" messages={[...turns, message({ id: "u2", role: "user", content: "and the logs?" })]} />);
    expect(viewport.scrollTop).toBe(2000);
  });

  it("never moves the page: no scrollIntoView anywhere in the transcript", () => {
    const spy = vi.fn();
    Element.prototype.scrollIntoView = spy;
    render(<AiMessageList {...listProps} conversationKey="c1" highlightActionId="act-1" pendingApprovals={[approval()]} messages={[message({ id: "a", content: "Proposed." })]} streaming streamContent="…" />);
    expect(spy).not.toHaveBeenCalled();
  });

  it("keeps the decision tray outside the viewport, folds it, and opens it again for a new card", () => {
    const view = render(<AiMessageList {...listProps} messages={[]} pendingApprovals={[approval()]} />);
    const tray = document.querySelector("[data-pending-approvals]") as HTMLElement;
    expect(tray.closest("[data-ai-scroll]")).toBeNull();
    const toggle = within(tray).getByRole("button", { name: /待审批操作/ });
    expect(toggle).toHaveAttribute("aria-expanded", "true");
    fireEvent.click(toggle);
    expect(toggle).toHaveAttribute("aria-expanded", "false");
    expect(tray.querySelectorAll("[data-approval-card]")).toHaveLength(0);
    view.rerender(<AiMessageList {...listProps} messages={[]} pendingApprovals={[approval(), approval({ actionId: "act-2", toolCallId: "tc-2" })]} />);
    expect(toggle).toHaveAttribute("aria-expanded", "true");
    expect(tray.querySelectorAll("[data-approval-card]")).toHaveLength(2);
  });

  it("shows an executed command as a receipt: exit code, server, the command and its last output", () => {
    const action: HostedAction = {
      id: "act-9", conversationId: "c1", messageId: "m", toolCallId: "t9", serverId: "srv-1", actionType: "execute_command", actionName: "Execute command",
      params: JSON.stringify({ serverId: "srv-1", command: "nginx -t" }), status: "COMPLETED", riskLevel: "low", effectiveRisk: "low", autoApproved: false,
      result: JSON.stringify({ command: "nginx -t", exitCode: 0, stdout: "syntax is ok", stderr: "" }),
      errorMessage: null, createdAt: "", approvedAt: null, executedAt: null, completedAt: null, server: { id: "srv-1", name: "web-1", host: "10.0.0.1" },
    };
    render(<AiMessageList {...listProps} messages={[message({ id: "m", hostedActions: [action] })]} />);
    const receipt = document.querySelector("[data-action-summary]") as HTMLElement;
    expect(within(receipt).getByText("退出码 0").getAttribute("data-exit-code")).toBe("0");
    expect(receipt.querySelector("[data-action-command]")?.textContent).toBe("$ nginx -t");
    expect(within(receipt).getByText("syntax is ok")).toBeInTheDocument();
    expect(within(receipt).getByText("web-1")).toBeInTheDocument();
  });
});

describe("three tiers in the composer", () => {
  const switcher = (requested: ConvItem["automationMode"], caps: AiCapabilities = everything) => {
    const onRequestMode = vi.fn();
    render(
      <AiModeSwitcher
        capabilities={caps}
        requested={requested ?? "ASSISTED"}
        effective={resolveEffectiveMode({ requested, caps, now: NOW })}
        hostingEnabled
        onRequestMode={onRequestMode}
      />,
    );
    return { onRequestMode };
  };

  it("shows a legacy plan-only conversation as Manual, read-only, and moves it on to Manual", () => {
    const { onRequestMode } = switcher("PLAN_ONLY");
    expect(screen.getByRole("button", { name: "手动" })).toHaveAttribute("aria-pressed", "true");
    expect(screen.getByText("只读规划")).toBeInTheDocument();
    fireEvent.click(screen.getByRole("button", { name: "手动" }));
    expect(onRequestMode).toHaveBeenCalledWith("ASSISTED");
  });

  it("folds the explanation behind an info button on a phone", () => {
    switcher("AUTO");
    const hint = document.querySelector("[data-mode-hint]") as HTMLElement;
    expect(hint.className).toContain("hidden sm:block");
    fireEvent.click(screen.getByRole("button", { name: "模式说明" }));
    expect(hint.className).not.toContain("hidden");
    expect(screen.getByRole("button", { name: "模式说明" })).toHaveAttribute("aria-expanded", "true");
  });

  it("explains a cap with the way to lift it: a settings link for an administrator, a pointer for anyone else", () => {
    const view = render(<AiModeCapBanner isPlatformAdmin notice={{ reason: "policy_always", mode: "FULL_AUTO", effective: "FULL_AUTO" }} />);
    expect(screen.getByText(/所以“全自动”目前也会逐条弹出确认卡片/)).toBeInTheDocument();
    expect(screen.getByRole("link", { name: "调整审批策略" })).toHaveAttribute("href", "/settings#commandApproval");
    view.unmount();
    const pinned = render(<AiModeCapBanner isPlatformAdmin notice={{ reason: "target_policy_ceiling", mode: "FULL_AUTO", effective: "AUTO" }} />);
    expect(screen.getByRole("link", { name: "查看覆盖规则" })).toHaveAttribute("href", "/settings#approval-overrides");
    pinned.unmount();
    render(<AiModeCapBanner isPlatformAdmin={false} notice={{ reason: "platform_ceiling", mode: "FULL_AUTO", effective: "AUTO" }} />);
    expect(screen.queryByRole("link")).not.toBeInTheDocument();
    expect(screen.getByText("如需放开，请联系平台管理员。")).toBeInTheDocument();
  });
});

describe("Full auto that lasts", () => {
  it("offers half an hour to seven days, preselects four hours, and confirms a week", () => {
    const onConfirm = vi.fn();
    render(<AiFullAutoDialog open busy={false} maxTtlMinutes={10_080} defaultTtlMinutes={240} allowCritical pinnedServerNames={["主节点"]} onCancel={vi.fn()} onConfirm={onConfirm} />);
    const windows = screen.getByRole("group", { name: "有效期" });
    expect(Array.from(windows.querySelectorAll("button")).map((button) => button.textContent)).toEqual(["30 分钟", "2 小时", "4 小时", "8 小时", "1 天", "7 天"]);
    expect(screen.getByRole("button", { name: "4 小时" })).toHaveAttribute("aria-pressed", "true");
    expect(screen.getByText(/每轮最多自动执行 20 项变更，一次回答最多 25 轮工具调用.*最多连续 10 次/)).toBeInTheDocument();
    expect(screen.getByText(/受保护、涉及密钥或无法核对原内容的配置变更.*始终需要确认/)).toBeInTheDocument();
    fireEvent.click(screen.getByRole("button", { name: "7 天" }));
    fireEvent.click(screen.getByRole("button", { name: "开启 7 天" }));
    expect(onConfirm).toHaveBeenCalledWith(10_080);
  });

  it("says a renewal starts the window again", () => {
    render(<AiFullAutoDialog open busy={false} maxTtlMinutes={10_080} defaultTtlMinutes={240} allowCritical={false} pinnedServerNames={[]} renewing onCancel={vi.fn()} onConfirm={vi.fn()} />);
    expect(screen.getByText("从现在起重新计时。")).toBeInTheDocument();
  });

  const conversation: ConvItem = {
    id: "conv-1", title: "上线 nginx", providerId: "p", model: "gpt-4o", systemPrompt: null, temperature: 0.7, maxTokens: 4096,
    topP: 1, frequencyPenalty: 0, presencePenalty: 0, enableVision: false, hostingEnabled: true, automationMode: "FULL_AUTO",
    createdBy: "u", createdAt: "2026-12-01T00:00:00.000Z", updatedAt: "2026-12-01T00:00:00.000Z", provider: null,
  };
  const controller = (expiresAt: string): AutomationModeController => ({
    requested: "FULL_AUTO",
    effective: resolveEffectiveMode({ requested: "FULL_AUTO", expiresAt, caps: everything, now: NOW }),
    hostingEnabled: true,
    busy: false,
    fullAutoDialogOpen: false,
    requestMode: vi.fn(),
    confirmFullAuto: vi.fn(),
    closeFullAutoDialog: vi.fn(),
    dropToConfirm: vi.fn(),
    fullAutoLockMessage: null,
  });
  const header = (automation: AutomationModeController, onToggleSettings = vi.fn()) => render(
    <AiChatHeader
      activeConv={conversation}
      activeProvider={null}
      currentModelCaps={{ vision: false, document: false, video: false, audio: false }}
      onToggleSidebar={vi.fn()}
      onToggleSettings={onToggleSettings}
      onClearMessages={vi.fn()}
      onRenameConv={vi.fn()}
      onExportConv={vi.fn()}
      automation={automation}
    />,
  );

  it("counts a long window down in days, renews it from the badge, and steps back to Manual in one click", () => {
    const automation = controller("2026-12-17T07:55:00.000Z");
    header(automation);
    const timer = screen.getByRole("timer", { name: "全自动模式还剩 6 天 23 小时" });
    expect(timer).toHaveTextContent("全自动 · 剩余 6 天 23 小时");
    fireEvent.click(timer.closest("button")!);
    expect(automation.requestMode).toHaveBeenCalledWith("FULL_AUTO");
    fireEvent.click(screen.getByRole("button", { name: "退回手动" }));
    expect(automation.dropToConfirm).toHaveBeenCalledOnce();
  });

  it("keeps the header to one row: rename, export and clear sit in a menu below the desktop width", () => {
    const onToggleSettings = vi.fn();
    header(controller("2026-12-10T09:00:00.000Z"), onToggleSettings);
    const bar = document.querySelector("[data-ai-chat-header]") as HTMLElement;
    expect(bar.className).toMatch(/flex min-w-0 shrink-0 items-center/);
    expect(bar.className).not.toMatch(/flex-wrap/);
    fireEvent.click(screen.getByRole("button", { name: "设置" }));
    expect(onToggleSettings).toHaveBeenCalledOnce();
    fireEvent.click(screen.getByRole("button", { name: "更多操作" }));
    const menu = screen.getByRole("menu", { name: "更多操作" });
    expect(within(menu).getAllByRole("menuitem").map((item) => item.textContent)).toEqual(["重命名", "导出", "清空"]);
  });

  it.each(["AUTO", "FULL_AUTO"] as const)("continues a job in %s by itself up to ten times in a row", async (mode) => {
    vi.useFakeTimers();
    try {
      const turn = (id: string): Message => message({
        id,
        hostedActions: [{
          id: `act-${id}`, conversationId: "c1", messageId: id, toolCallId: "tc", serverId: "srv-1", actionType: "execute_command",
          actionName: "Execute command", params: "{}", status: "COMPLETED", riskLevel: "low", effectiveRisk: "low", autoApproved: false, result: null,
          errorMessage: null, createdAt: "2026-12-10T00:00:00.000Z", approvedAt: null, executedAt: null, completedAt: null, server: null,
        }],
      });
      const watched = (actionId: string): Record<string, TrackedAction> => ({
        [actionId]: { actionId, conversationId: "c1", phase: "settled", status: "COMPLETED", commandRequestId: "cmd", autoContinue: true, live: null, pollFailed: false, cancel: "idle" },
      });
      const continueConversation = vi.fn(async () => true);
      type Props = Parameters<typeof useAiContinuation>[0];
      const base: Props = { activeConvId: "c1", messages: [turn("m0")], tracked: watched("act-m0"), streaming: false, composerDirty: false, continueConversation, mode };
      const hook = renderHook((props: Props) => useAiContinuation(props), { initialProps: base });
      for (let index = 0; index < 10; index += 1) {
        hook.rerender({ ...base, messages: [turn(`m${index}`)], tracked: watched(`act-m${index}`) });
        await act(async () => { await vi.advanceTimersByTimeAsync(AUTO_CONTINUE_DELAY_MS); });
      }
      expect(continueConversation).toHaveBeenCalledTimes(10);
      hook.rerender({ ...base, messages: [turn("m-next")], tracked: watched("act-m-next") });
      expect(hook.result.current).toMatchObject({ state: "available", limitReached: true, limit: 10 });
    } finally {
      vi.useRealTimers();
    }
  });
});

describe("starting work on a server is one click", () => {
  afterEach(() => vi.restoreAllMocks());

  it("pins the only server in one click", () => {
    const onChange = vi.fn();
    render(<AiPinnedServers servers={[{ id: "srv-1", name: "web-1", host: "10.0.0.1" }]} pinnedIds={[]} canEdit onChange={onChange} />);
    fireEvent.click(screen.getByRole("button", { name: "固定 web-1" }));
    expect(onChange).toHaveBeenCalledWith(["srv-1"]);
  });

  it("starts a conversation on a server, in the chosen tier, from the empty page", () => {
    const onQuickStart = vi.fn();
    render(
      <AiEmptyState
        hasProviders
        sidebarShown
        onNewConv={vi.fn()}
        onOpenSidebar={vi.fn()}
        onQuickStart={onQuickStart}
        capabilities={everything}
        servers={[{ id: "srv-1", name: "web-1", host: "10.0.0.1" }, { id: "srv-2", name: "db-1", host: "10.0.0.2" }]}
      />,
    );
    fireEvent.change(screen.getByRole("combobox", { name: "要操作的服务器" }), { target: { value: "srv-2" } });
    fireEvent.click(screen.getByRole("button", { name: "自动" }));
    fireEvent.click(screen.getByRole("button", { name: "开始对话" }));
    expect(onQuickStart).toHaveBeenCalledWith({ serverId: "srv-2", mode: "AUTO" });
  });

  it("locks the tiers the account may not choose, and offers no quick start without the server tools", () => {
    const view = render(<AiEmptyState hasProviders sidebarShown onNewConv={vi.fn()} onOpenSidebar={vi.fn()} onQuickStart={vi.fn()} capabilities={{ ...everything, canFullAuto: false }} servers={[]} />);
    expect(screen.getByRole("button", { name: "全自动" })).toBeDisabled();
    view.unmount();
    const onNewConv = vi.fn();
    render(<AiEmptyState hasProviders sidebarShown onNewConv={onNewConv} onOpenSidebar={vi.fn()} onQuickStart={vi.fn()} capabilities={DEFAULT_AI_CAPABILITIES} />);
    expect(document.querySelector("[data-ai-quick-start]")).toBeNull();
    fireEvent.click(screen.getByRole("button", { name: "新对话" }));
    expect(onNewConv).toHaveBeenCalledOnce();
  });
});

describe("the settings open as a sheet over the transcript", () => {
  beforeEach(() => vi.clearAllMocks());

  it.each([
    ["zh", "当前模式：手动（只读）", "请在输入栏上方查看模式说明或切换模式。", "关闭设置"],
    ["en", "Current mode: Manual (read-only)", "Use the controls above the message box to review or change the mode.", "Close settings"],
  ] as const)("shows the saved mode as text in %s and closes with its button or Escape", (locale, mode, hint, close) => {
    const onClose = vi.fn();
    render(
      <AiSettingsPanel
        settingsForm={{ model: "gpt-4o", systemPrompt: "", temperature: 0.7, maxTokens: 4096, topP: 1, frequencyPenalty: 0, presencePenalty: 0, enableVision: false, hostingEnabled: true }}
        setSettingsForm={vi.fn()}
        modelList={[]}
        modelsLoading={false}
        modelDropdownOpen={false}
        setModelDropdownOpen={vi.fn()}
        modelSearch=""
        setModelSearch={vi.fn()}
        currentModelSupportsVision={false}
        onSaveSettings={vi.fn()}
        onRefreshModels={vi.fn()}
        currentMode="PLAN_ONLY"
        onClose={onClose}
      />,
      { locale },
    );
    const sheet = document.querySelector("[data-ai-settings-panel]") as HTMLElement;
    expect(sheet.className).toMatch(/absolute inset-x-0 top-0 z-20 max-h-\[min\(36rem,85%\)\] overflow-y-auto/);
    expect(sheet.querySelector("[data-mode]")).toBeNull();
    expect(sheet).toHaveTextContent(mode);
    expect(sheet).toHaveTextContent(hint);
    fireEvent.keyDown(sheet, { key: "Escape" });
    expect(onClose).toHaveBeenCalledOnce();
    fireEvent.click(screen.getByRole("button", { name: close }));
    expect(onClose).toHaveBeenCalledTimes(2);
  });
});
