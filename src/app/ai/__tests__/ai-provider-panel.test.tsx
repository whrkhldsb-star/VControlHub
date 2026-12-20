import { renderWithI18n as render } from "@/lib/i18n/__tests__/test-helpers";
import { act, fireEvent, screen, waitFor } from "@testing-library/react";
import userEvent from "@testing-library/user-event";
import { beforeEach, describe, expect, it, vi } from "vitest";

import { AiProviderPanel } from "../ai-provider-panel";
import { useProviderForm } from "../hooks/use-provider-form";
import { DEFAULT_PROV_FORM } from "../ai-types";
import { api } from "@/lib/http/api-client";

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
    await userEvent.click(screen.getByRole("button", { name: "编辑 OpenAI" }));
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
    await userEvent.click(screen.getByRole("button", { name: "编辑 OpenAI" }));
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

  it("clears the typed credential on an origin or preset change and requires the new destination's key", async () => {
    const user = userEvent.setup();
    const setProvForm = vi.fn();
    render(<AiProviderPanel show providers={[providerFixture]} provForm={{ ...DEFAULT_PROV_FORM, apiKey: "old" }}
      onClose={vi.fn()} onCreateProvider={vi.fn()} onDeleteProvider={vi.fn()}
      onRefreshProviders={vi.fn()} setProvForm={setProvForm} />);
    await user.click(screen.getByRole("button", { name: "Anthropic" }));
    expect(setProvForm.mock.calls.at(-1)?.[0]({ ...DEFAULT_PROV_FORM, apiKey: "old" }).apiKey).toBe("");
    await user.click(screen.getByRole("button", { name: "编辑 OpenAI" }));
    const key = screen.getByLabelText(/API Key/);
    const endpoint = screen.getByLabelText("Base URL");
    await user.type(key, "private");
    fireEvent.change(endpoint, { target: { value: "https://api.openai.com/v2" } });
    expect(key).toHaveValue("private");
    fireEvent.change(endpoint, { target: { value: "https://new.example/v1" } });
    expect(key).toHaveValue("");
    expect(key).toBeRequired();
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
    await userEvent.click(screen.getByRole("button", { name: "编辑 OpenAI" }));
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
    await userEvent.click(screen.getByRole("button", { name: "编辑 OpenAI" }));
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
    await userEvent.click(screen.getByRole("button", { name: "编辑 OpenAI" }));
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

    await user.click(screen.getByRole("button", { name: "禁用" }));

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

    await user.click(screen.getByRole("button", { name: "编辑 OpenAI" }));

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
