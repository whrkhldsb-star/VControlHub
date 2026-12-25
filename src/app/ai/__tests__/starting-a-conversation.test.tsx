import { screen, waitFor } from "@testing-library/react";
import userEvent from "@testing-library/user-event";
import { beforeEach, describe, expect, it, vi } from "vitest";

import { api } from "@/lib/http/api-client";
import { renderWithI18n as render } from "@/lib/i18n/__tests__/test-helpers";
import { AiClient } from "../ai-client";
import { AiEmptyState } from "../ai-empty-state";
import { type AiCapabilities, DEFAULT_AI_CAPABILITIES } from "../ai-automation-mode";
import type { ConvItem, Provider } from "../ai-types";

vi.mock("@/lib/http/api-client", () => ({ api: { get: vi.fn(), post: vi.fn(), patch: vi.fn(), delete: vi.fn() }, apiRequest: vi.fn() }));
vi.mock("next/navigation", () => ({
  useRouter: () => ({ push: vi.fn() }),
  useSearchParams: () => new URLSearchParams(window.location.search),
}));
vi.mock("@/components/toast-provider", () => ({
  useToast: () => ({ addToast: vi.fn() }),
  ToastProvider: ({ children }: { children: React.ReactNode }) => children,
}));

const provider = { id: "p1", name: "OpenAI", type: "OPENAI_COMPATIBLE", defaultModel: "m", availableModels: "m", isDefault: true, enabled: true, settings: "{}" } as Provider;
const conversation = (overrides: Partial<ConvItem>) => ({
  id: "c1", title: "New conversation", providerId: "p1", model: "m", systemPrompt: null, temperature: 0.7, maxTokens: 4096, topP: 1,
  frequencyPenalty: 0, presencePenalty: 0, enableVision: false, hostingEnabled: true, automationMode: "ASSISTED", pinnedServerIds: [],
  createdBy: "u1", createdAt: "2026-05-27T00:00:00.000Z", updatedAt: "2026-05-27T00:00:00.000Z",
  provider: { id: "p1", name: "OpenAI", type: "OPENAI_COMPATIBLE" }, ...overrides,
} as ConvItem);
const capabilities: AiCapabilities = { ...DEFAULT_AI_CAPABILITIES, canUseServerTools: true, canReadServers: true, canExecute: true, canAuto: true, aiMaxAutomationMode: "auto" };

function serve(conversations: ConvItem[], messages: unknown[] = []) {
  vi.mocked(api.get).mockImplementation(async (url: string) => {
    if (url === "/api/ai/conversations") return { conversations };
    const open = conversations.find((conv) => url === `/api/ai/conversations/${conv.id}`);
    return open ? { conversation: { ...open, messages } } : { models: [] };
  });
}

beforeEach(() => {
  sessionStorage.clear();
  window.history.replaceState({}, "", "/ai");
  vi.clearAllMocks();
  Element.prototype.scrollIntoView = vi.fn();
  Object.defineProperty(window, "matchMedia", {
    configurable: true, writable: true,
    value: (query: string) => ({ matches: query.includes("min-width"), addEventListener: vi.fn(), removeEventListener: vi.fn() }),
  });
  vi.mocked(api.post).mockResolvedValue({ conversation: conversation({ id: "c2" }) });
});

describe("New conversation while one is open", () => {
  const open = async (conv: ConvItem, messages: unknown[] = []) => {
    const user = userEvent.setup();
    serve([conv], messages);
    render(<AiClient initialProviders={[provider]} initialConversations={[conv]} capabilities={capabilities} />);
    await user.click(screen.getByRole("button", { name: conv.title === "New conversation" ? "未命名对话" : conv.title }));
    await screen.findByRole("textbox", { name: "消息输入" });
    await waitFor(() => expect(api.get).toHaveBeenCalledWith(`/api/ai/conversations/${conv.id}`, { signal: expect.any(AbortSignal) }));
    return user;
  };
  const start = () => screen.getByRole("button", { name: "新对话" });

  it("goes on with the open one while nothing was asked in it", async () => {
    const user = await open(conversation({}));
    await user.click(start());
    expect(api.post).not.toHaveBeenCalled();
    await waitFor(() => expect(screen.getByRole("textbox", { name: "消息输入" })).toHaveFocus());
  });

  it.each([
    ["it has a question", conversation({}), [{ id: "m1", conversationId: "c1", role: "user", content: "磁盘满了", imageUrls: "[]", createdAt: "2026-05-27T00:00:00.000Z" }]],
    ["someone named it", conversation({ title: "磁盘排查" }), []],
    ["it is pinned to a server", conversation({ pinnedServerIds: ["srv"], pinnedServerNames: ["web-1"] }), []],
  ])("starts another when %s", async (_case, conv, messages) => {
    const user = await open(conv, messages);
    if (messages.length > 0) await screen.findByText("磁盘满了");
    await user.click(start());
    await waitFor(() => expect(api.post).toHaveBeenCalledWith("/api/ai/conversations", expect.anything()));
  });
});

describe("the start screen", () => {
  const props = { hasProviders: true, sidebarShown: false, onNewConv: vi.fn(), onOpenSidebar: vi.fn(), capabilities, servers: [{ id: "s1", name: "web-1", host: "10.0.0.1" }, { id: "s2", name: "web-2", host: "10.0.0.2" }] };

  it("offers the tier used last first", async () => {
    const onQuickStart = vi.fn();
    render(<AiEmptyState {...props} startingTier="AUTO" onQuickStart={onQuickStart} />);
    await userEvent.click(screen.getByRole("button", { name: "开始对话" }));
    expect(onQuickStart).toHaveBeenCalledWith({ serverId: null, mode: "AUTO" });
  });

  it("starts an example with the server and tier it shows", async () => {
    const onExample = vi.fn();
    render(<AiEmptyState {...props} onQuickStart={vi.fn()} onExample={onExample} />);
    await userEvent.selectOptions(screen.getByRole("combobox"), "s2");
    await userEvent.click(screen.getByText("自动", { exact: true }));
    await userEvent.click(screen.getByRole("button", { name: "磁盘占用清理" }));
    expect(onExample).toHaveBeenCalledWith(expect.any(String), { serverId: "s2", mode: "AUTO" });
  });

  it("creates the example's conversation on that server, in that tier", async () => {
    const user = userEvent.setup();
    serve([]);
    render(<AiClient initialProviders={[provider]} initialConversations={[]} capabilities={capabilities} servers={props.servers} />);
    await user.selectOptions(screen.getByRole("combobox"), "s2");
    await user.click(screen.getByText("自动", { exact: true }));
    await user.click(screen.getByRole("button", { name: "磁盘占用清理" }));
    await waitFor(() => expect(api.post).toHaveBeenCalledWith("/api/ai/conversations", expect.objectContaining({ pinnedServerIds: ["s2"], automationMode: "AUTO" })));
  });
});
