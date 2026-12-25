import { fireEvent, render as renderComponent, screen, within } from "@testing-library/react";
import { describe, expect, it, vi } from "vitest";

import { renderWithI18n as render } from "@/lib/i18n/__tests__/test-helpers";
import { AiMessageList } from "../ai-message-list";
import { I18nProvider } from "@/lib/i18n/provider";
import { copyText } from "@/lib/ui/clipboard";
import { renderMessageMarkdown } from "../ai-markdown-renderer";
import type { HostedAction, Message } from "../ai-types";
import type { TrackedAction } from "../hooks/use-hosted-action-tracker";

vi.mock("../ai-markdown-renderer", { spy: true });
vi.mock("@/lib/ui/clipboard", () => ({ copyText: vi.fn(async () => true) }));

const historyMessage = (i: number): Message => ({ id: `m${i}`, conversationId: "c", role: "assistant", content: `Reference **${i}**`,
  reasoningContent: null, imageUrls: "[]", model: null, inputTokens: null, outputTokens: null, latencyMs: null, createdAt: "2026-12-11T00:00:00Z" });

/**
 * A model that thinks before it answers streams reasoning first. With
 * reasoning and no answer text yet, the reply bubble needed text and the
 * waiting hint needed no reasoning: the thinking was hidden, and so was the hint.
 */
describe("AiMessageList while streaming", () => {
  const base = {
    messages: [],
    pendingApprovals: [],
    approvalBusyById: {},
    onApproval: vi.fn(),
    currentModelCaps: {} as never,
    onDrop: vi.fn(),
    onDragOver: vi.fn(),
  };

  it("reparses only the streaming tail across six updates with 500 historical messages", () => {
    const messages = Array.from({ length: 500 }, (_, i) => historyMessage(i));
    const list = (tail: string) => <AiMessageList {...base} messages={messages} streaming streamContent={tail} streamReasoning="" />;
    // Count actual executions of the renderer inside React.memo, not parent updates or elapsed time.
    const parses = vi.mocked(renderMessageMarkdown);
    parses.mockClear();
    const view = render(list(""));
    expect(parses).toHaveBeenCalledTimes(500);
    parses.mockClear();
    for (let i = 1; i <= 6; i++) view.rerender(list(`Tail ${i}`));
    expect(parses).toHaveBeenCalledTimes(6);
    expect(screen.getByText("499", { selector: "strong" })).toBeVisible();
    expect(screen.getByText("Tail 6")).toBeVisible();
  });

  it("updates localized code copy, card state and disclosure within the same historical message", async () => {
    const msg = historyMessage(0);
    const action: HostedAction = { id: "a", conversationId: "c", messageId: msg.id, toolCallId: "t", serverId: null, server: null,
      actionType: "list_servers", actionName: "Inventory", status: "EXECUTING", riskLevel: "low", effectiveRisk: "low", params: "{}", autoApproved: true,
      result: null, errorMessage: null, createdAt: msg.createdAt, approvedAt: null, completedAt: null, executedAt: null };
    const source = { ...msg, content: "```text\nreference output\n```", hostedActions: [action] };
    const messages = [source];
    const tracked: TrackedAction = { actionId: action.id, conversationId: "c", phase: "running", status: "EXECUTING", commandRequestId: null, autoContinue: false, live: null, pollFailed: false, cancel: "idle" };
    const list = (history: Message[], locale: "zh" | "en", state = tracked) => <I18nProvider initialLocale={locale}><AiMessageList {...base} messages={history} trackedActions={{ [action.id]: state }} streaming={false} streamContent="" streamReasoning="" /></I18nProvider>;
    const view = renderComponent(list(messages, "zh"));
    expect(screen.getByRole("button", { name: "复制" })).toBeInTheDocument();
    view.rerender(list(messages, "en", { ...tracked, pollFailed: true }));
    expect(screen.getByText("Could not read the status; retrying…")).toBeVisible();
    view.rerender(list([{ ...source, hostedActions: [{ ...action, status: "COMPLETED" }] }], "en", { ...tracked, phase: "settled", status: "COMPLETED" }));
    expect(screen.getByText("Completed")).toBeVisible();
    fireEvent.click(screen.getByRole("button", { name: "Copy" }));
    expect(await screen.findByText("Copied")).toBeVisible();
    expect(copyText).toHaveBeenCalledWith("reference output\n");
    view.rerender(list([{ ...msg, content: "", withheld: true }], "en"));
    expect(screen.queryByText("reference output")).not.toBeInTheDocument();
    expect(screen.getByText("This reply is no longer shown")).toBeVisible();
  });

  it("shows the reasoning before any answer text arrives", () => {
    render(<AiMessageList {...base} streaming streamContent="" streamReasoning="Checking the disk first." />);
    expect(screen.getByText("Checking the disk first.")).toBeVisible();
  });

  it("shows the waiting hint while nothing has arrived", () => {
    render(<AiMessageList {...base} streaming streamContent="" streamReasoning="" />);
    expect(screen.getByText(/思考|Thinking/)).toBeInTheDocument();
  });

  it("shows what the pending actions will run, not only their names", () => {
    // The card gave a name, a risk and a raw server id: a command, a file's new content or a playbook was approved unseen.
    const approval = (actionId: string, actionType: string, params: Record<string, unknown>) => ({
      toolCallId: `call-${actionId}`,
      actionId,
      actionName: actionType,
      actionType,
      effectiveRisk: "high",
      riskLevel: "high",
      params,
    });
    render(
      <AiMessageList
        {...base}
        streaming={false}
        streamContent=""
        streamReasoning=""
        pendingApprovals={[
          approval("a1", "execute_command", { serverId: "srv", command: "rm -rf /var/cache/app", reason: "free disk" }),
          approval("a2", "modify_config", { configPath: "/etc/nginx/nginx.conf", content: "worker_processes 8;" }),
          approval("a3", "deploy_docker", { imageName: "redis:7", containerName: "cache", envVars: JSON.stringify({ REDIS_PASSWORD: "s3cret" }) }),
          approval("a4", "run_playbook", { playbookName: "Nightly cleanup" }),
          approval("a5", "manage_cron", { taskId: "task-1", action: "pause" }),
        ]}
      />,
    );
    expect(screen.getByText("rm -rf /var/cache/app")).toBeInTheDocument();
    expect(screen.getByText("free disk")).toBeInTheDocument();
    expect(screen.getByText("/etc/nginx/nginx.conf")).toBeInTheDocument();
    expect(screen.getByText("worker_processes 8;")).toBeInTheDocument();
    expect(screen.getByText("redis:7")).toBeInTheDocument();
    expect(screen.getByText("Nightly cleanup")).toBeInTheDocument();
    expect(screen.getByText("pause")).toBeInTheDocument();
    // Variable names are shown for a container, their values are not.
    expect(screen.getByText("REDIS_PASSWORD")).toBeInTheDocument();
    expect(screen.queryByText(/s3cret/)).not.toBeInTheDocument();
  });

  it("keeps the approvals tray under the transcript, at most 45% of the column, scrolling inside itself, and foldable", () => {
    const approval = (actionId: string, command: string) => ({
      toolCallId: `call-${actionId}`, actionId, actionName: "execute_command", actionType: "execute_command", riskLevel: "high", effectiveRisk: "high", params: { serverId: "srv", command },
    });
    const { container } = render(<AiMessageList {...base} streaming={false} streamContent="" streamReasoning=""
      pendingApprovals={[approval("a1", "systemctl restart nginx"), approval("a2", "df -h")]} />);
    const tray = screen.getByRole("region", { name: "待审批操作" });
    expect(container.querySelector("[data-ai-scroll]")!.contains(tray)).toBe(false);
    expect(tray).toHaveClass("max-h-[45%]", "min-h-0", "shrink-0", "flex-col");
    expect(within(tray).getByText("df -h").closest(".overflow-y-auto")).toHaveClass("min-h-0", "flex-1", "overscroll-contain");
    const toggle = within(tray).getByRole("button", { expanded: true });
    fireEvent.click(toggle);
    expect(toggle).toHaveAttribute("aria-expanded", "false");
    expect(within(tray).queryByText("df -h")).not.toBeInTheDocument();
  });

  it("says that the history could not be loaded instead of inviting a first message", () => {
    // A failed load left the list empty, and an empty list drew "start the conversation": a conversation
    // with weeks of messages looked as if nothing had been said in it.
    const onRetryLoad = vi.fn();
    render(<AiMessageList {...base} streaming={false} streamContent="" streamReasoning="" loadError="这段对话的记录没有加载出来" onRetryLoad={onRetryLoad} />);
    expect(screen.getByRole("alert")).toHaveTextContent("这段对话的记录没有加载出来");
    expect(screen.queryByText(/拖拽|粘贴/)).not.toBeInTheDocument();
    fireEvent.click(screen.getByRole("button", { name: "重试" }));
    expect(onRetryLoad).toHaveBeenCalledOnce();
  });
});
