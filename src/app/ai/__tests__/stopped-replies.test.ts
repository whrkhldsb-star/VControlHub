import { act, renderHook, waitFor } from "@testing-library/react";
import { describe, expect, it, vi } from "vitest";
import { useState } from "react";
import { useAiChatStream } from "../hooks/use-ai-chat-stream";
import type { Message } from "../ai-types";

const { api, apiRequest } = vi.hoisted(() => ({ api: { get: vi.fn() }, apiRequest: vi.fn() }));
vi.mock("@/lib/http/api-client", () => ({ api, apiRequest }));
vi.mock("@/lib/i18n/use-locale", () => ({ useI18n: () => ({ t: (key: string) => key }) }));

const user = { id: "user", role: "user", conversationId: "chat", content: "question" } as Message;
const marker = { id: "marker", conversationId: "chat", role: "assistant", content: "interrupted", interrupted: true };
const page = (...messages: unknown[]) => ({ conversation: { messages: [user, ...messages] } });

async function start() {
  let stream!: ReadableStreamDefaultController<Uint8Array>;
  apiRequest.mockResolvedValueOnce(new Response(new ReadableStream({ start(controller) {
    stream = controller;
    controller.enqueue(new TextEncoder().encode('data: {"type":"content","content":"first step"}\n\n'));
  } }), { headers: { "X-AI-Interruption-Id": marker.id } }));
  const { result } = renderHook(() => {
    const [messages, setMessages] = useState([user]);
    const chat = useAiChatStream({
      activeConvId: "chat", activeConv: null, setMessages, refreshConversations: vi.fn(), addToast: vi.fn(),
    });
    return { ...chat, messages };
  });
  act(() => { void result.current.sendMessage({ content: "question", imageUrls: [], imageBase64: [], fileAttachments: [] }); });
  await waitFor(() => expect(result.current.streamContent).toBe("first step"));
  act(() => {
    result.current.stopGeneration();
    stream.close();
  });
  return result;
}

describe("a manually stopped answer", () => {
  it("retains the visible text while the stop commits and reconciles it with that generation's marker", async () => {
    api.get.mockResolvedValueOnce(page()).mockResolvedValueOnce(page(marker));
    const result = await start();
    expect(result.current.streaming).toBe(false);
    expect(result.current.messages.at(-1)).toMatchObject({ stoppedHere: true, content: "first step" });
    await waitFor(() => expect(api.get).toHaveBeenCalledTimes(2));
    expect(result.current.messages).toHaveLength(2);
    expect(result.current.messages.at(-1)).toMatchObject({ id: marker.id, interrupted: true, content: "first step" });
    api.get.mockResolvedValueOnce(page({ ...marker, content: "", withheld: true }));
    await act(() => result.current.refreshActiveMessages());
    expect(result.current.messages.at(-1)).toMatchObject({ withheld: true, content: "" });
    expect(result.current.messages.at(-1)?.stoppedHere).toBeUndefined();
  });

  it("removes the preview if a fresh read refuses access", async () => {
    api.get.mockRejectedValueOnce(new Error("forbidden"));
    const result = await start();
    await waitFor(() => expect(result.current.messages).toEqual([user]));
  });
});
