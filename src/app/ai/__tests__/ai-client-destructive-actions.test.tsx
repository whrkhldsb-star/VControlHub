import { fireEvent, screen, waitFor } from "@testing-library/react";
import { renderWithI18n as render } from "@/lib/i18n/__tests__/test-helpers";
import userEvent from "@testing-library/user-event";
import { beforeEach, describe, expect, it, vi } from "vitest";

import { AiClient } from "../ai-client";
import type { ConvItem, Message, Provider } from "../ai-types";
import { api, apiRequest } from "@/lib/http/api-client";
import { openRowMenuItem } from "@/test/row-actions";

vi.mock("@/lib/http/api-client", () => ({ api: { get: vi.fn(), post: vi.fn(), patch: vi.fn(), delete: vi.fn() }, apiRequest: vi.fn() }));
vi.mock("next/navigation", () => ({
  useRouter: () => ({ push: vi.fn() }),
  useSearchParams: () => new URLSearchParams(window.location.search),
}));

const addToastMock = vi.fn();
vi.mock("@/components/toast-provider", () => ({
  useToast: () => ({ addToast: addToastMock }),
  ToastProvider: ({ children }: { children: React.ReactNode }) => children,
}));

vi.mock("next/image", () => ({
  default: ({
    unoptimized: _unoptimized,
    fill: _fill,
    ...props
  }: React.ImgHTMLAttributes<HTMLImageElement> & { unoptimized?: boolean; fill?: boolean }) => {
    // eslint-disable-next-line @next/next/no-img-element
    return <img alt="" {...props} />;
  },
}));

const provider: Provider = {
  id: "provider-1",
  name: "OpenAI",
  type: "OPENAI_COMPATIBLE",
  apiKey: "",
  baseUrl: "https://api.openai.com/v1",
  defaultModel: "gpt-4o-mini",
  availableModels: "gpt-4o-mini",
  isDefault: true,
  enabled: true,
  settings: "{}",
  createdAt: "2026-05-27T00:00:00.000Z",
  updatedAt: "2026-05-27T00:00:00.000Z",
};

const conversation: ConvItem = {
  id: "conv-1",
  title: "生产排障助手",
  providerId: "provider-1",
  model: "gpt-4o-mini",
  systemPrompt: null,
  temperature: 0.7,
  maxTokens: 4096,
  topP: 1,
  frequencyPenalty: 0,
  presencePenalty: 0,
  enableVision: false,
  hostingEnabled: false,
  createdBy: "user-1",
  createdAt: "2026-05-27T00:00:00.000Z",
  updatedAt: "2026-05-27T00:00:00.000Z",
  provider: { id: "provider-1", name: "OpenAI", type: "OPENAI_COMPATIBLE" },
};

function mockAiFetches() {
  vi.mocked(api.get).mockImplementation(async (input, init) => {
    const url = String(input);
    if (url === "/api/ai/conversations/conv-1" && !init) {
      return { conversation: { ...conversation, messages: [] } };
    }
    if (url === "/api/ai/models?providerId=provider-1") {
      return { models: [{ id: "gpt-4o-mini", name: "gpt-4o-mini" }] };
    }
    if (url === "/api/ai/conversations") {
      return { conversations: [conversation] };
    }
    if (url === "/api/ai/providers") {
      return { providers: [provider] };
    }
    return {};
  });
}

describe("AiClient destructive actions", () => {
  beforeEach(() => {
    sessionStorage.clear();
    window.history.replaceState({}, "", "/ai");
    vi.clearAllMocks();
    Element.prototype.scrollIntoView = vi.fn();
    Object.defineProperty(window, "matchMedia", {
      writable: true,
      value: vi.fn().mockImplementation((query: string) => ({
        matches: query.includes("min-width"),
        media: query,
        onchange: null,
        addListener: vi.fn(),
        removeListener: vi.fn(),
        addEventListener: vi.fn(),
        removeEventListener: vi.fn(),
        dispatchEvent: vi.fn(),
      })),
    });
    mockAiFetches();
  });

  it("keeps provider controls out of a chat-only workspace", () => {
    render(<AiClient userId="user-1" initialProviders={[provider]} initialConversations={[]} canManageProviders={false} />);
    expect(screen.queryByRole("button", { name: "提供商管理" })).not.toBeInTheDocument();
    expect(screen.queryByRole("button", { name: /编辑提供商|添加提供商/ })).not.toBeInTheDocument();
  });

  it("uses an in-app dialog before deleting a conversation instead of a browser confirm", async () => {
    const user = userEvent.setup();
    const confirmSpy = vi.spyOn(window, "confirm");

    render(<AiClient canManageProviders userId="user-1" initialProviders={[provider]} initialConversations={[conversation]} />);

    await user.click(screen.getByText("生产排障助手"));
    await screen.findByText(/OpenAI · gpt-4o-mini/);
    await user.click(await openRowMenuItem(user, "删除对话"));

    expect(confirmSpy).not.toHaveBeenCalled();
    const dialog = screen.getByRole("dialog", { name: "删除对话" });
    expect(dialog).toHaveTextContent("生产排障助手");
    expect(api.delete).not.toHaveBeenCalledWith("/api/ai/conversations/conv-1");

    await user.click(screen.getByRole("button", { name: "取消" }));
    expect(screen.queryByRole("dialog", { name: "删除对话" })).not.toBeInTheDocument();
    expect(api.delete).not.toHaveBeenCalledWith("/api/ai/conversations/conv-1");

    await user.click(await openRowMenuItem(user, "删除对话"));
    await user.click(screen.getByRole("button", { name: "确认删除" }));

    await waitFor(() => {
      expect(api.delete).toHaveBeenCalledWith("/api/ai/conversations/conv-1");
    });
  });

  it("keeps the clear-message dialog open and surfaces API failure", async () => {
    const user = userEvent.setup();
    const confirmSpy = vi.spyOn(window, "confirm");
    vi.mocked(api.patch).mockRejectedValueOnce(new Error("清空失败"));

    render(<AiClient canManageProviders userId="user-1" initialProviders={[provider]} initialConversations={[conversation]} />);
    await user.click(screen.getByText("生产排障助手"));
    await screen.findByText(/OpenAI · gpt-4o-mini/);

    await user.click(screen.getByRole("button", { name: /清空/ }));

    expect(confirmSpy).not.toHaveBeenCalled();
    expect(screen.getByRole("dialog", { name: "清空对话消息" })).toBeInTheDocument();

    await user.click(screen.getByRole("button", { name: "确认清空" }));

    expect(await screen.findByRole("alert")).toHaveTextContent("清空失败");
    expect(screen.getByRole("dialog", { name: "清空对话消息" })).toBeInTheDocument();
  });

  it("opens a rename dialog instead of using prompt and updates the title through the conversations API", async () => {
    const user = userEvent.setup();
    const promptSpy = vi.spyOn(window, "prompt");

    render(<AiClient canManageProviders userId="user-1" initialProviders={[provider]} initialConversations={[conversation]} />);
    await user.click(screen.getByText("生产排障助手"));
    await screen.findByText(/OpenAI · gpt-4o-mini/);
    await user.click(screen.getByRole("button", { name: "重命名" }));

    expect(promptSpy).not.toHaveBeenCalled();
    expect(screen.getByRole("dialog", { name: "修改对话标题" })).toBeInTheDocument();

    await user.clear(screen.getByLabelText("新标题"));
    await user.type(screen.getByLabelText("新标题"), "新的标题");
    await user.click(screen.getByRole("button", { name: "保存标题" }));

    await waitFor(() => {
      expect(api.patch).toHaveBeenCalledWith("/api/ai/conversations/conv-1", { title: "新的标题" });
    });
    expect(addToastMock).toHaveBeenCalledWith("success", "对话标题已更新");
  });

  it("keeps a newly created conversation when refreshing the list fails", async () => {
    const user = userEvent.setup();
    vi.mocked(api.post).mockResolvedValue({ conversation });
    vi.mocked(api.get).mockImplementation(async url => {
      if (url === "/api/ai/conversations") throw new Error("offline");
      return { conversation: { ...conversation, messages: [] } };
    });
    render(<AiClient canManageProviders userId="user-1" initialProviders={[provider]} initialConversations={[]} />);
    const [create] = screen.getAllByRole("button", { name: "新对话" });
    if (!create) throw new Error("Missing new conversation button");
    await user.click(create);
    expect(await screen.findByRole("button", { name: "生产排障助手 的更多操作" })).toBeInTheDocument();
    expect(addToastMock).toHaveBeenCalledWith("warning", expect.stringContaining("刷新失败"));
  });

  it("gives the same account-specific permission guidance on New conversation as on the empty screen", async () => {
    render(<AiClient initialProviders={[]} initialConversations={[]} />);
    const hint = screen.getByText(/为本账号开通提供商管理权限/);
    await userEvent.click(screen.getByRole("button", { name: "新对话" }));
    expect(addToastMock).toHaveBeenCalledWith("error", hint.textContent);
    expect(screen.queryByRole("dialog")).not.toBeInTheDocument();
    expect(api.post).not.toHaveBeenCalled();
  });

  it("opens the provider setup as an accessible dialog when no enabled provider exists", async () => {
    const user = userEvent.setup();
    vi.mocked(api.get).mockResolvedValue({});

    render(<AiClient canManageProviders userId="user-1" initialProviders={[]} initialConversations={[]} />);

    await user.click(screen.getAllByRole("button", { name: "新对话" })[0]!);

    expect(addToastMock).toHaveBeenCalledWith("error", "请先添加一个 AI 提供商");
    const dialog = screen.getByRole("dialog", { name: "AI 提供商管理" });
    expect(dialog).toHaveAttribute("aria-modal", "true");
    expect(screen.getByLabelText("关闭提供商管理")).toBeInTheDocument();
    expect(api.post).not.toHaveBeenCalled();
  });

  it("uses an in-app dialog before deleting a provider", async () => {
    const user = userEvent.setup();
    const confirmSpy = vi.spyOn(window, "confirm");

    render(<AiClient canManageProviders userId="user-1" initialProviders={[provider]} initialConversations={[conversation]} />);

    await user.click(screen.getByRole("button", { name: "提供商管理" }));
    // Deleting is the provider row's dangerous action, in its menu.
    await user.click(await openRowMenuItem(user, "删除", screen.getByRole("dialog", { name: "AI 提供商管理" })));

    expect(confirmSpy).not.toHaveBeenCalled();
    const dialog = screen.getByRole("dialog", { name: "删除提供商" });
    expect(dialog).toHaveTextContent("OpenAI");
    expect(api.delete).not.toHaveBeenCalledWith("/api/ai/providers/provider-1");

    await user.click(screen.getByRole("button", { name: "确认删除" }));

    await waitFor(() => {
      expect(api.delete).toHaveBeenCalledWith("/api/ai/providers/provider-1");
    });
  });

  it("restores a failed question and its edited draft after reopening and resends the named draft once", async () => {
    mockAiFetches();
    const open = async () => {
      window.history.replaceState({}, "", "/ai?c=conv-1");
      const view = render(<AiClient initialProviders={[provider]} initialConversations={[conversation]} />);
      return { ...view, input: await screen.findByPlaceholderText(/输入消息/) };
    };
    const first = await open();
    vi.mocked(apiRequest).mockResolvedValueOnce(Response.json({ error: "provider unavailable" }, { status: 502 }));
    fireEvent.change(first.input, { target: { value: "磁盘还剩多少？" } });
    await userEvent.click(screen.getByRole("button", { name: "发送消息" }));
    expect(await screen.findByText(/未发送/)).toBeVisible();
    expect(screen.getByText("磁盘还剩多少？", { selector: "p" })).toBeVisible();
    fireEvent.change(first.input, { target: { value: "只看今天" } });
    first.unmount();

    const reopened = await open();
    await waitFor(() => expect(reopened.input).toHaveValue("只看今天"));
    expect(screen.getByText("provider unavailable")).toBeVisible();
    vi.mocked(apiRequest).mockResolvedValueOnce(new Response('data: {"type":"done"}\n\n'));
    await userEvent.click(screen.getByRole("button", { name: "重发“只看今天”" }));
    await waitFor(() => expect(screen.queryByText(/未发送/)).not.toBeInTheDocument());
    expect(apiRequest).toHaveBeenCalledTimes(2);
    expect(JSON.parse(String(vi.mocked(apiRequest).mock.calls.at(-1)?.[1]?.body))).toMatchObject({
      conversationId: "conv-1", content: "只看今天",
    });
    reopened.unmount();
    expect((await open()).input).toHaveValue("");
  });

  it("prevents duplicate hosted-action confirmation and refreshes messages after confirmation", async () => {
    const user = userEvent.setup();
    const refreshedMessage: Message = {
      id: "msg-tool-result",
      conversationId: "conv-1",
      role: "assistant",
      content: "命令请求已创建",
      reasoningContent: null,
      imageUrls: "[]",
      model: null,
      inputTokens: null,
      outputTokens: null,
      latencyMs: null,
      createdAt: "2026-05-27T00:01:00.000Z",
    };
    let confirmCalls = 0;
    vi.mocked(api.patch).mockImplementation(async () => {
      confirmCalls += 1;
      return { success: true, action: { id: "act-1" } };
    });
    vi.mocked(api.get).mockImplementation(async (input, init) => {
      const url = String(input);
      if (url === "/api/ai/conversations/conv-1" && !init) {
        return { conversation: { ...conversation, messages: confirmCalls > 0 ? [refreshedMessage] : [] } };
      }
      if (url === "/api/ai/models?providerId=provider-1") {
        return { models: [{ id: "gpt-4o-mini", name: "gpt-4o-mini" }] };
      }
      if (url === "/api/ai/conversations") {
        return { conversations: [conversation] };
      }
      return {};
    });
    vi.mocked(apiRequest).mockImplementationOnce(async () => {
      const stream = new ReadableStream({
        start(controller) {
          const encoder = new TextEncoder();
          controller.enqueue(encoder.encode(`data: ${JSON.stringify({ type: "content", content: "我需要确认" })}\n\n`));
          controller.enqueue(encoder.encode(`data: ${JSON.stringify({ type: "tool_approval_needed", toolCallId: "tc-1", actionId: "act-1", actionName: "重启服务", actionType: "restart_service", riskLevel: "high", effectiveRisk: "high", params: { serverId: "srv-1" } })}\n\n`));
          controller.enqueue(encoder.encode(`data: ${JSON.stringify({ type: "done", inputTokens: 1, outputTokens: 1, latencyMs: 10 })}\n\n`));
          controller.close();
        },
      });
      return new Response(stream, { status: 200 });
    });

    render(<AiClient canManageProviders userId="user-1" initialProviders={[provider]} initialConversations={[conversation]} />);
    await user.click(screen.getByText("生产排障助手"));
    await screen.findByText(/OpenAI · gpt-4o-mini/);
    await user.type(screen.getByPlaceholderText(/输入消息/), "重启 nginx");
    await user.click(screen.getByRole("button", { name: "发送消息" }));

    const approveButton = await screen.findByRole("button", { name: "确认创建请求" });
    await Promise.all([user.click(approveButton), user.click(approveButton)]);

    await waitFor(() => expect(confirmCalls).toBe(1));
    await waitFor(() => expect(screen.getByText("命令请求已创建")).toBeInTheDocument());
  });

  it("restores pending hosted actions after reload and shows their final state", async () => {
    const user = userEvent.setup();
    let confirmed = false;
    const hostedMessage = (): Message => ({
      id: "msg-cron",
      conversationId: "conv-1",
      role: "assistant",
      content: "(无响应内容)",
      reasoningContent: null,
      imageUrls: "[]",
      toolCalls: "[]",
      toolCallId: null,
      model: "gpt-4o-mini",
      inputTokens: 10,
      outputTokens: 5,
      latencyMs: 1200,
      createdAt: "2026-05-27T00:01:00.000Z",
      hostedActions: [
        {
          id: "act-cron",
          conversationId: "conv-1",
          messageId: "msg-cron",
          toolCallId: "tool-cron",
          serverId: null,
          actionType: "manage_cron",
          actionName: "管理定时任务",
          params: JSON.stringify({ action: "pause", taskId: "task-1" }),
          status: confirmed ? "COMPLETED" : "PENDING_APPROVAL",
          riskLevel: "medium",
          effectiveRisk: "medium",
          autoApproved: false,
          result: confirmed
            ? JSON.stringify({ id: "task-1", status: "PAUSED" })
            : null,
          errorMessage: null,
          createdAt: new Date().toISOString(),
          approvedAt: confirmed ? "2026-05-27T00:02:00.000Z" : null,
          executedAt: confirmed ? "2026-05-27T00:02:00.000Z" : null,
          completedAt: confirmed ? "2026-05-27T00:02:00.000Z" : null,
          server: null,
        },
      ],
    });
    vi.mocked(api.patch).mockImplementation(async () => {
      confirmed = true;
      return { success: true, action: hostedMessage().hostedActions?.[0] };
    });
    vi.mocked(api.get).mockImplementation(async (input, init) => {
      const url = String(input);
      if (url === "/api/ai/conversations/conv-1" && !init) {
        return { conversation: { ...conversation, messages: [hostedMessage()] } };
      }
      if (url === "/api/ai/models?providerId=provider-1") {
        return { models: [{ id: "gpt-4o-mini", name: "gpt-4o-mini" }] };
      }
      if (url === "/api/ai/conversations") {
        return { conversations: [conversation] };
      }
      return {};
    });

    render(
      <AiClient
        userId="user-1"
        initialProviders={[provider]}
        initialConversations={[conversation]}
      />,
    );
    await user.click(screen.getByText("生产排障助手"));

    expect((await screen.findAllByText("管理定时任务")).length).toBeGreaterThan(0);
    expect(screen.getByText("等待确认")).toBeInTheDocument();
    expect(screen.queryByText("(无响应内容)")).not.toBeInTheDocument();
    // The decision tray sits under the transcript, outside its scroll viewport.
    expect(screen.getByText(/待审批操作/).closest("[data-pending-approvals]")).not.toBeNull();
    expect(screen.getByText(/待审批操作/).closest("[data-ai-scroll]")).toBeNull();

    await user.click(screen.getByRole("button", { name: "确认执行" }));

    await waitFor(() => {
      expect(api.patch).toHaveBeenCalledWith("/api/ai/hosted-actions/act-cron", { action: "confirm" });
      expect(screen.getByText("已完成")).toBeInTheDocument();
      expect(
        screen.queryByRole("button", { name: "确认执行" }),
      ).not.toBeInTheDocument();
    });
  });

  it("keeps the optimistic user message and surfaces chat HTTP failures after stream teardown", async () => {
    const user = userEvent.setup();
    vi.mocked(apiRequest).mockResolvedValueOnce(Response.json({ error: "provider quota exceeded" }, { status: 429 }));

    render(<AiClient canManageProviders userId="user-1" initialProviders={[provider]} initialConversations={[conversation]} />);
    await user.click(screen.getByText("生产排障助手"));
    await screen.findByText(/OpenAI · gpt-4o-mini/);
    await user.type(screen.getByPlaceholderText(/输入消息/), "检查磁盘");
    await user.click(screen.getByRole("button", { name: "发送消息" }));

    await waitFor(() => {
      expect(screen.getByText("检查磁盘", { selector: "p" })).toBeInTheDocument();
      expect(screen.getByPlaceholderText(/输入消息/)).toHaveValue("检查磁盘");
      expect(screen.getByText(/provider quota exceeded/)).toBeInTheDocument();
    });
    expect(addToastMock).toHaveBeenCalledWith("error", "provider quota exceeded");
  });

  it("preserves /ai?c=<id> on initial mount and strips Next router markers when clearing ?panel=providers", async () => {
    window.history.replaceState({ __NA: true, _N: true }, "", "/ai?c=conv-1&panel=providers");

    render(<AiClient canManageProviders userId="user-1" initialProviders={[provider]} initialConversations={[conversation]} />);

    expect(await screen.findByRole("dialog", { name: "AI 提供商管理" })).toBeInTheDocument();
    expect(await screen.findByText(/OpenAI · gpt-4o-mini/)).toBeInTheDocument();
    expect(window.location.search).toBe("?c=conv-1");
    expect(window.history.state?.__NA).toBeUndefined();
    expect(window.history.state?._N).toBeUndefined();
  });
});
