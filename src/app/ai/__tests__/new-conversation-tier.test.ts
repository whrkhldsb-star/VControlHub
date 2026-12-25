import { act, renderHook } from "@testing-library/react";
import { beforeEach, describe, expect, it, vi } from "vitest";

const post = vi.hoisted(() => vi.fn());
vi.mock("@/lib/http/api-client", () => ({ api: { post } }));

import { useAiSendActions } from "../hooks/use-ai-send-actions";

type Props = Parameters<typeof useAiSendActions>[0];
const props = (overrides: Partial<Props>) => ({
  activeConvId: null, owner: undefined, streaming: false, input: "", setInput: vi.fn(), imageUrls: [], setImageUrls: vi.fn(),
  fileAttachments: [], setFileAttachments: vi.fn(), setMessages: vi.fn(), sendMessage: vi.fn(),
  providers: [{ id: "p1", name: "Provider", defaultModel: "m", isDefault: true, enabled: true }], refreshConversations: vi.fn(),
  upsertConversation: vi.fn(), setActiveConvId: vi.fn(), addToast: vi.fn(), serverToolsByDefault: true, ...overrides,
}) as unknown as Props;

describe("the tier of a new conversation", () => {
  beforeEach(() => post.mockReset().mockResolvedValue({ conversation: { id: "c1" } }));

  it.each([
    ["Manual when nothing was chosen before", {}, undefined, "ASSISTED"],
    ["the tier used last", { startingTier: "AUTO" as const }, undefined, "AUTO"],
    ["the tier chosen in the quick start", { startingTier: "AUTO" as const }, { automationMode: "ASSISTED" as const }, "ASSISTED"],
  ])("is %s", async (_case, overrides, options, automationMode) => {
    const { result } = renderHook(() => useAiSendActions(props(overrides)));
    await act(async () => { await result.current.handleNewConv(options); });
    expect(post).toHaveBeenCalledWith("/api/ai/conversations", { providerId: "p1", model: "m", hostingEnabled: true, automationMode });
  });

  it("asks for no server tools when the account cannot use them", async () => {
    const { result } = renderHook(() => useAiSendActions(props({ serverToolsByDefault: false, startingTier: "AUTO" })));
    await act(async () => { await result.current.handleNewConv(); });
    expect(post).toHaveBeenCalledWith("/api/ai/conversations", { providerId: "p1", model: "m", hostingEnabled: false });
  });
});
