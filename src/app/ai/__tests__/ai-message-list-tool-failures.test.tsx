import { screen, within } from "@testing-library/react";
import { describe, expect, it, vi } from "vitest";

import { renderWithI18n as render } from "@/lib/i18n/__tests__/test-helpers";
import { AiMessageList } from "../ai-message-list";
import type { Message } from "../ai-types";

/** A call that fails before it has a card used to leave an empty bubble: only the model's later answer said why. */
describe("AiMessageList and calls that failed before they had a card", () => {
  const base = {
    pendingApprovals: [], approvalBusyById: {}, onApproval: vi.fn(), currentModelCaps: {} as never,
    onDrop: vi.fn(), onDragOver: vi.fn(), streaming: false, streamContent: "", streamReasoning: "",
  };
  const message = (id: string, role: string, fields: Partial<Message> = {}): Message => ({
    id, conversationId: "c1", role, content: "", reasoningContent: null, imageUrls: "[]", model: "standin-1",
    inputTokens: 0, outputTokens: 0, latencyMs: 100, createdAt: "2026-12-22T08:00:00.000Z", ...fields,
  });
  const failedCall = (n: number, actionType: string | null): Message[] => [
    message(`a${n}`, "assistant", { toolCalls: JSON.stringify([{ id: `call-${n}`, type: "function", function: { name: "execute_command", arguments: "{}" } }]) }),
    message(`t${n}`, "tool", { toolCallId: `call-${n}`, content: JSON.stringify({ redacted: true, data: null }), toolFailure: { actionType, reason: "未指定服务器" } }),
  ];

  it("says, for each such call in a row, which action failed and why, without an empty bubble to copy", () => {
    render(<AiMessageList {...base} onRegenerate={vi.fn()} messages={[
      message("q", "user", { content: "请巡检" }),
      ...failedCall(1, "execute_command"), ...failedCall(2, "execute_command"), ...failedCall(3, null),
      message("done", "assistant", { content: "没有找到服务器。" }),
    ]} />);

    const lines = document.querySelectorAll("[data-tool-failure]");
    expect([...lines].map((line) => line.textContent)).toEqual(["执行命令 失败：未指定服务器", "执行命令 失败：未指定服务器", "一个操作 失败：未指定服务器"]);
    // Each failed call keeps its own reply, which has nothing to copy; the answer after them still does.
    for (const line of lines) expect(within(line.closest("[class*=rounded-2xl]") as HTMLElement).queryByRole("button", { name: /复制/ })).toBeNull();
    expect(screen.getAllByRole("button", { name: /复制/ })).toHaveLength(2);
  });
});
