import { renderWithI18n as render } from "@/lib/i18n/__tests__/test-helpers";
import { act, fireEvent, screen, waitFor } from "@testing-library/react";
import userEvent from "@testing-library/user-event";
import { beforeEach, describe, expect, it, vi } from "vitest";

import { AiProviderPanel } from "../ai-provider-panel";
import { useProviderForm } from "../hooks/use-provider-form";
import { DEFAULT_PROV_FORM } from "../ai-types";
import { api } from "@/lib/http/api-client";
import { MORE_ACTIONS, openRowMenuItem } from "@/test/row-actions";

vi.mock("@/lib/http/api-client", () => ({ api: { get: vi.fn(), post: vi.fn(), patch: vi.fn() } }));

const addToastMock = vi.hoisted(() => vi.fn());
vi.mock("@/components/toast-provider", () => ({
  useToast: () => ({ addToast: addToastMock }),
  ToastProvider: ({ children }: { children: React.ReactNode }) => children,
}));

const providerFixture = {
  id: "provider-1",
  name: "OpenAI",
  type: "OPENAI_COMPATIBLE",
  apiKey: "",
  baseUrl: "https://api.openai.com/v1",
  defaultModel: "gpt-4o-mini",
  availableModels: "gpt-4o-mini,gpt-4o",
  isDefault: true,
  enabled: true,
  settings: "{}",
  createdAt: "2026-05-27T00:00:00.000Z",
  updatedAt: "2026-05-27T00:00:00.000Z",
};

describe("AiProviderPanel", () => {
  beforeEach(() => {
    vi.clearAllMocks();
  });

  it.each([
    { ids: ["first", "second"], selected: "first" },
    { ids: ["only"], selected: "only" },
    { ids: ["first", DEFAULT_PROV_FORM.defaultModel], selected: DEFAULT_PROV_FORM.defaultModel },
  ])("submits the displayed default after fetching $ids without touching the selector", async ({ ids, selected }) => {
    function Panel() {
      const { provForm, setProvForm, handleCreateProvider } = useProviderForm({ refreshProviders: vi.fn(), addToast: addToastMock });
      return <AiProviderPanel show providers={[]} provForm={provForm} setProvForm={setProvForm}
        onClose={vi.fn()} onCreateProvider={handleCreateProvider} onDeleteProvider={vi.fn()} onRefreshProviders={vi.fn()} />;
    }
    vi.mocked(api.post).mockResolvedValueOnce({ models: ids.map((id) => ({ id })) }).mockResolvedValueOnce({});
    render(<Panel />);
    fireEvent.change(screen.getByLabelText("名称"), { target: { value: "Test" } });
    fireEvent.change(screen.getByLabelText("API Key"), { target: { value: "test-key" } });
    await userEvent.click(screen.getByRole("button", { name: /获取模型清单/ }));
    expect(screen.getByLabelText("默认模型")).toHaveValue(selected);
    await userEvent.click(screen.getByRole("button", { name: "添加提供商" }));
    expect(api.post).toHaveBeenLastCalledWith("/api/ai/providers", expect.objectContaining({ defaultModel: selected }));
  });

  it("[B3] names the provider just added where the form stood, and starts a chat with it or brings the form back", async () => {
    const user = userEvent.setup();
    const onClose = vi.fn();
    const onStartConversation = vi.fn();
    function Panel() {
      const { provForm, setProvForm, handleCreateProvider } = useProviderForm({ refreshProviders: vi.fn(), addToast: addToastMock });
      return <AiProviderPanel show providers={[]} provForm={provForm} setProvForm={setProvForm} onClose={onClose}
        onCreateProvider={handleCreateProvider} onStartConversation={onStartConversation} onDeleteProvider={vi.fn()} onRefreshProviders={vi.fn()} />;
    }
    vi.mocked(api.post).mockResolvedValue({ provider: { id: "p-new", name: "替身模型" } });
    render(<Panel />);
    await user.type(screen.getByLabelText("名称"), "替身模型");
    await user.type(screen.getByLabelText("API Key"), "sk-standin");
    await user.click(screen.getByRole("button", { name: "添加提供商" }));

    expect(await screen.findByText("已添加提供商“替身模型”")).toBeInTheDocument();
    // The emptied form does not stand there as if nothing had happened.
    expect(screen.queryByLabelText("名称")).not.toBeInTheDocument();
    expect(screen.getByRole("button", { name: "开始对话" })).toHaveFocus();
    await user.click(screen.getByRole("button", { name: "再添加一个" }));
    expect(screen.getByLabelText("名称")).toHaveValue("");

    await user.type(screen.getByLabelText("名称"), "替身模型");
    await user.type(screen.getByLabelText("API Key"), "sk-standin");
    await user.click(screen.getByRole("button", { name: "添加提供商" }));
    await user.click(await screen.findByRole("button", { name: "开始对话" }));
    expect(onClose).toHaveBeenCalledOnce();
    expect(onStartConversation).toHaveBeenCalledWith("p-new");
  });

  it("lists a provider by its endpoint and model, and by its model alone on the type's default endpoint", () => {
    const panel = (baseUrl: string) => <AiProviderPanel show providers={[{ ...providerFixture, baseUrl }]} provForm={DEFAULT_PROV_FORM}
      onClose={vi.fn()} onCreateProvider={vi.fn()} onDeleteProvider={vi.fn()} onRefreshProviders={vi.fn()} setProvForm={vi.fn()} />;
    const view = render(panel(providerFixture.baseUrl));
    expect(screen.getByText(`${providerFixture.baseUrl} · gpt-4o-mini`)).toBeInTheDocument();
    view.unmount();
    render(panel(""));
    expect(screen.getByText("gpt-4o-mini")).toBeInTheDocument();
    expect(screen.queryByText(/·\s*gpt-4o-mini/)).not.toBeInTheDocument();
  });

  it("replaces an unavailable default when fetching a saved provider's models", async () => {
    vi.mocked(api.get).mockResolvedValueOnce({ models: [{ id: "available" }] });
    vi.mocked(api.patch).mockResolvedValueOnce({});
    render(<AiProviderPanel show providers={[providerFixture]} provForm={DEFAULT_PROV_FORM}
      onClose={vi.fn()} onCreateProvider={vi.fn()} onDeleteProvider={vi.fn()}
      onRefreshProviders={vi.fn()} setProvForm={vi.fn()} />);
    await userEvent.click(screen.getByRole("button", { name: "编辑" }));
    await userEvent.click(screen.getByRole("button", { name: /获取模型清单/ }));
    expect(screen.getByLabelText("默认模型")).toHaveValue("available");
    await userEvent.click(screen.getByRole("button", { name: "保存修改" }));
    expect(api.patch).toHaveBeenCalledWith("/api/ai/providers/provider-1", expect.objectContaining({ defaultModel: "available" }));
  });

  it("says a saved key was refused and shows the saved list only as such", async () => {
    const refusal = "提供商拒绝访问（401）。请检查 API Key 是否有效、是否有读取模型清单的权限。";
    vi.mocked(api.get).mockResolvedValueOnce({ models: [{ id: "gpt-4o-mini" }, { id: "gpt-4o" }], fallbackReason: refusal });
    render(<AiProviderPanel show providers={[providerFixture]} provForm={DEFAULT_PROV_FORM}
      onClose={vi.fn()} onCreateProvider={vi.fn()} onDeleteProvider={vi.fn()}
      onRefreshProviders={vi.fn()} setProvForm={vi.fn()} />);
    await userEvent.click(screen.getByRole("button", { name: "编辑" }));
    await userEvent.click(screen.getByRole("button", { name: /获取模型清单/ }));

    const notice = await screen.findByRole("alert");
    expect(notice).toHaveTextContent(refusal);
    expect(notice).toHaveTextContent("这里列出的是上次保存的清单");
    expect(addToastMock).not.toHaveBeenCalledWith("success", expect.anything());
  });

  it("discards a model probe after the credentials change", async () => {
    let resolve!: (value: unknown) => void;
    vi.mocked(api.post).mockReturnValueOnce(new Promise((done) => { resolve = done; }));
    const props = {
      show: true, providers: [], provForm: { ...DEFAULT_PROV_FORM, apiKey: "old-key" },
      onClose: vi.fn(), onCreateProvider: vi.fn(), onDeleteProvider: vi.fn(),
      onRefreshProviders: vi.fn(), setProvForm: vi.fn(),
    };
    const { rerender } = render(<AiProviderPanel {...props} />);
    await userEvent.click(screen.getByRole("button", { name: /获取模型清单/ }));
    const signal = vi.mocked(api.post).mock.calls[0]?.[2]?.signal;
    rerender(<AiProviderPanel {...props} provForm={{ ...props.provForm, apiKey: "new-key" }} />);
    await act(async () => resolve({ models: [{ id: "obsolete-model" }] }));
    expect(props.setProvForm).not.toHaveBeenCalled();
    expect(screen.queryByText("obsolete-model")).not.toBeInTheDocument();
    expect(signal?.aborted).toBe(true);
  });

  it("fills Gemini's OpenAI-compatible base URL for the Google type", async () => {
    // The Google branch posts to {baseUrl}/chat/completions; the bare /v1beta
    // root has no such route.
    const setProvForm = vi.fn();
    render(<AiProviderPanel show providers={[]} provForm={DEFAULT_PROV_FORM}
      onClose={vi.fn()} onCreateProvider={vi.fn()} onDeleteProvider={vi.fn()}
      onRefreshProviders={vi.fn()} setProvForm={setProvForm} />);
    await userEvent.selectOptions(screen.getByLabelText("类型"), "GOOGLE");
    const update = setProvForm.mock.calls.at(-1)?.[0] as (form: typeof DEFAULT_PROV_FORM) => typeof DEFAULT_PROV_FORM;
    expect(update(DEFAULT_PROV_FORM).baseUrl).toBe("https://generativelanguage.googleapis.com/v1beta/openai");
  });

  it("[F-17] keeps a new provider's key whatever is chosen or typed around it, with the address above the key", async () => {
    const user = userEvent.setup();
    function Panel() {
      const { provForm, setProvForm, handleCreateProvider } = useProviderForm({ refreshProviders: vi.fn(), addToast: addToastMock });
      return <AiProviderPanel show providers={[]} provForm={provForm} setProvForm={setProvForm}
        onClose={vi.fn()} onCreateProvider={handleCreateProvider} onDeleteProvider={vi.fn()} onRefreshProviders={vi.fn()} />;
    }
    render(<Panel />);
    const endpoint = screen.getByLabelText("Base URL");
    const key = screen.getByLabelText("API Key");
    // The form is filled from the top: the address comes before the key.
    expect(endpoint.compareDocumentPosition(key) & Node.DOCUMENT_POSITION_FOLLOWING).toBeTruthy();
    await user.type(screen.getByLabelText("名称"), "Relay");
    await user.type(key, "sk-relay-key-1");
    await user.clear(endpoint);
    await user.type(endpoint, "http://127.0.0.1:44080/v1");
    await user.tab();
    expect(key).toHaveValue("sk-relay-key-1");
    await user.click(screen.getByRole("button", { name: "Anthropic" }));
    await user.selectOptions(screen.getByLabelText("类型"), "OPENAI_COMPATIBLE");
    expect(key).toHaveValue("sk-relay-key-1");
  });

  it("[F-17] clears a saved provider's typed key only when its address is left on another origin, and says so", async () => {
    const user = userEvent.setup();
    render(<AiProviderPanel show providers={[providerFixture]} provForm={DEFAULT_PROV_FORM}
      onClose={vi.fn()} onCreateProvider={vi.fn()} onDeleteProvider={vi.fn()}
      onRefreshProviders={vi.fn()} setProvForm={vi.fn()} />);
    await user.click(screen.getByRole("button", { name: "编辑" }));
    const key = screen.getByLabelText(/API Key/);
    const endpoint = screen.getByLabelText("Base URL");
    await user.type(key, "private");
    await user.clear(endpoint);
    await user.type(endpoint, "https://api.openai.com/v2");
    await user.tab();
    expect(key).toHaveValue("private");
    // While typing, the origin passes through many values: nothing is cleared until the field is left.
    await user.clear(endpoint);
    await user.type(endpoint, "https://new.example/v1");
    expect(key).toHaveValue("private");
    await user.tab();
    expect(key).toHaveValue("");
    expect(key).toBeRequired();
    expect(key).toHaveAccessibleDescription("地址已改到另一个服务，之前填写的 Key 已清空：请填写新地址的 API Key。");
    await user.type(key, "new-key");
    expect(screen.queryByText(/之前填写的 Key 已清空/)).not.toBeInTheDocument();
  });

  it("[F-17] offers each provider's actions by the rule for list rows and says what each did", async () => {
    const user = userEvent.setup();
    const onRefreshProviders = vi.fn();
    const onDeleteProvider = vi.fn();
    vi.mocked(api.patch).mockResolvedValue({});
    const second = { ...providerFixture, id: "provider-2", name: "Relay", isDefault: false };
    render(<AiProviderPanel show providers={[providerFixture, second]} provForm={DEFAULT_PROV_FORM}
      onClose={vi.fn()} onCreateProvider={vi.fn()} onDeleteProvider={onDeleteProvider}
      onRefreshProviders={onRefreshProviders} setProvForm={vi.fn()} />);
    expect(screen.getAllByRole("button", { name: "编辑" })).toHaveLength(2);
    expect(screen.getAllByRole("button", { name: MORE_ACTIONS })).toHaveLength(2);
    const relay = screen.getByRole("button", { name: "Relay 的更多操作" }).closest("[data-row-actions]")!.parentElement as HTMLElement;
    await user.click(await openRowMenuItem(user, "设为默认", relay));
    expect(api.patch).toHaveBeenLastCalledWith("/api/ai/providers/provider-2", { isDefault: true });
    await waitFor(() => expect(addToastMock).toHaveBeenCalledWith("success", "“Relay”已设为默认提供商"));
    expect(onRefreshProviders).toHaveBeenCalled();
    // The default one is not offered as a default again; disabling and deleting are its dangerous actions.
    await user.click(screen.getByRole("button", { name: "OpenAI 的更多操作" }));
    expect(screen.queryByRole("menuitem", { name: "设为默认" })).not.toBeInTheDocument();
    await user.click(screen.getByRole("menuitem", { name: "禁用" }));
    expect(api.patch).toHaveBeenLastCalledWith("/api/ai/providers/provider-1", { enabled: false });
    await waitFor(() => expect(addToastMock).toHaveBeenCalledWith("success", "已禁用“OpenAI”"));
    await user.click(await openRowMenuItem(user, "删除", relay));
    expect(onDeleteProvider).toHaveBeenCalledWith("provider-2");
  });

  it("rotates a key without resubmitting a model list refreshed while editing", async () => {
    vi.mocked(api.patch).mockResolvedValueOnce({});
    const provider = { ...providerFixture, availableModels: JSON.stringify(["old-model", "x".repeat(257)]) };
    const props = {
      show: true, providers: [provider], provForm: DEFAULT_PROV_FORM,
      onClose: vi.fn(), onCreateProvider: vi.fn(), onDeleteProvider: vi.fn(),
      onRefreshProviders: vi.fn(), setProvForm: vi.fn(),
    };
    const { rerender } = render(<AiProviderPanel {...props} />);
    await userEvent.click(screen.getByRole("button", { name: "编辑" }));
    rerender(<AiProviderPanel {...props} providers={[{ ...provider, availableModels: '["new-model"]' }]} />);
    await userEvent.type(screen.getByLabelText("API Key"), "replacement");
    await userEvent.click(screen.getByRole("button", { name: "保存修改" }));
    expect(vi.mocked(api.patch).mock.calls.at(-1)?.[1]).toEqual({
      apiKey: "replacement", expectedEndpoint: { type: provider.type, baseUrl: provider.baseUrl },
    });
  });

  it("requires the operator to choose a default when switching to a native provider", async () => {
    vi.mocked(api.patch).mockResolvedValueOnce({});
    render(<AiProviderPanel show providers={[providerFixture]} provForm={DEFAULT_PROV_FORM}
      onClose={vi.fn()} onCreateProvider={vi.fn()} onDeleteProvider={vi.fn()}
      onRefreshProviders={vi.fn()} setProvForm={vi.fn()} />);
    await userEvent.click(screen.getByRole("button", { name: "编辑" }));
    await userEvent.selectOptions(screen.getByLabelText("类型"), "ANTHROPIC");
    await userEvent.type(screen.getByLabelText("API Key"), "new-key");
    await userEvent.click(screen.getByRole("button", { name: "保存修改" }));
    expect(api.patch).not.toHaveBeenCalled();
    await userEvent.type(screen.getByLabelText("默认模型"), "native-model");
    await userEvent.click(screen.getByRole("button", { name: "保存修改" }));
    const patch = vi.mocked(api.patch).mock.calls.at(-1)?.[1];
    expect(patch).toMatchObject({ type: "ANTHROPIC", apiKey: "new-key", defaultModel: "native-model" });
  });

  it("locks editing and dismissal until a save finishes and prevents repeated PATCH requests", async () => {
    let resolve!: (value: unknown) => void;
    vi.mocked(api.patch).mockReturnValueOnce(new Promise((done) => { resolve = done; }));
    const onClose = vi.fn();
    render(<AiProviderPanel show providers={[providerFixture]} provForm={DEFAULT_PROV_FORM}
      onClose={onClose} onCreateProvider={vi.fn()} onDeleteProvider={vi.fn()}
      onRefreshProviders={vi.fn()} setProvForm={vi.fn()} />);
    await userEvent.click(screen.getByRole("button", { name: "编辑" }));
    const save = screen.getByRole("button", { name: "保存修改" });
    await userEvent.click(save);
    await userEvent.click(save);
    expect(api.patch).toHaveBeenCalledTimes(1);
    expect(screen.getByLabelText("名称")).toBeDisabled();
    await userEvent.keyboard("{Escape}");
    expect(onClose).not.toHaveBeenCalled();
    await act(async () => resolve({}));
    expect(screen.queryByRole("heading", { name: "编辑提供商" })).not.toBeInTheDocument();
  });

  it("shows a toast when toggling a provider fails instead of silently swallowing the error", async () => {
    const user = userEvent.setup();
    const onRefreshProviders = vi.fn();
    vi.mocked(api.patch).mockRejectedValueOnce(new Error("Provider update failed"));

    render(
      <AiProviderPanel
        show
        providers={[providerFixture]}
        provForm={DEFAULT_PROV_FORM}
        onClose={vi.fn()}
        onCreateProvider={vi.fn()}
        onDeleteProvider={vi.fn()}
        onRefreshProviders={onRefreshProviders}
        setProvForm={vi.fn()}
      />,
    );

    await user.click(await openRowMenuItem(user, "禁用"));

    await waitFor(() => {
      expect(addToastMock).toHaveBeenCalledWith("error", "Provider update failed");
    });
    expect(onRefreshProviders).not.toHaveBeenCalled();
  });

  it("fetches provider models from credentials and lets the user choose instead of typing models manually", async () => {
    const user = userEvent.setup();
    const setProvForm = vi.fn((updater) => {
      if (typeof updater === "function") updater(DEFAULT_PROV_FORM);
    });

    vi.mocked(api.post).mockResolvedValueOnce({
      models: [
        { id: "gpt-4o-mini", name: "gpt-4o-mini" },
        { id: "gpt-4o", name: "gpt-4o" },
      ],
    });

    render(
      <AiProviderPanel
        show
        providers={[]}
        provForm={{
          ...DEFAULT_PROV_FORM,
          name: "OpenAI",
          apiKey: "sk-test",
          baseUrl: "",
          defaultModel: "",
          availableModels: "",
        }}
        onClose={vi.fn()}
        onCreateProvider={vi.fn()}
        onDeleteProvider={vi.fn()}
        onRefreshProviders={vi.fn()}
        setProvForm={setProvForm}
      />,
    );

    expect(screen.queryByLabelText("可用模型")).not.toBeInTheDocument();

    await user.click(screen.getByRole("button", { name: /获取模型清单/ }));

    await waitFor(() => {
      expect(api.post).toHaveBeenCalledWith("/api/ai/models/probe", {
        type: "OPENAI_COMPATIBLE",
        apiKey: "sk-test",
      }, { signal: expect.any(AbortSignal) });
    });

    const combo = await screen.findByLabelText("默认模型");
    expect(combo).toHaveRole("combobox");
    expect(screen.getByRole("option", { name: "gpt-4o-mini" })).toBeInTheDocument();
    expect(screen.getByRole("option", { name: "gpt-4o" })).toBeInTheDocument();

    await user.selectOptions(combo, "gpt-4o");
    expect(setProvForm).toHaveBeenCalledWith(expect.any(Function));
  });

  it("lets users edit an existing provider inside the panel without browser prompts", async () => {
    const user = userEvent.setup();
    const setProvForm = vi.fn();

    render(
      <AiProviderPanel
        show
        providers={[providerFixture]}
        provForm={DEFAULT_PROV_FORM}
        onClose={vi.fn()}
        onCreateProvider={vi.fn()}
        onDeleteProvider={vi.fn()}
        onRefreshProviders={vi.fn()}
        setProvForm={setProvForm}
      />,
    );

    const promptSpy = vi.spyOn(window, "prompt");

    await user.click(screen.getByRole("button", { name: "编辑" }));

    expect(promptSpy).not.toHaveBeenCalled();
    expect(screen.getByRole("heading", { name: "编辑提供商" })).toBeInTheDocument();
    expect(screen.getByLabelText("名称")).toHaveValue("OpenAI");
    expect(screen.getByLabelText("Base URL")).toHaveValue("https://api.openai.com/v1");
    expect(screen.getByLabelText("默认模型")).toHaveValue("gpt-4o-mini");
    expect(screen.getByLabelText(/API Key/)).toHaveAttribute("placeholder", "留空保持不变");

    await user.clear(screen.getByLabelText("默认模型"));
    await user.type(screen.getByLabelText("默认模型"), "gpt-4o");
    await user.click(screen.getByRole("button", { name: "保存修改" }));

    await waitFor(() => {
      expect(api.patch).toHaveBeenCalledWith("/api/ai/providers/provider-1", { defaultModel: "gpt-4o" });
    });
  });
});
