import { act, fireEvent, screen } from "@testing-library/react";
import { afterEach, expect, it, vi } from "vitest";
import { renderHookWithI18n as renderHook, renderWithI18n as render } from "@/lib/i18n/__tests__/test-helpers";
import { formatDateTime } from "@/lib/datetime/format";
import { AiToolApprovalCard } from "../ai-tool-approval-card";
import { approvalFromFrame, useAiChatStream } from "../hooks/use-ai-chat-stream";
import { mergePendingApprovals } from "../ai-hosted-action-utils";

const { api, apiRequest } = vi.hoisted(() => ({ api: { patch: vi.fn(), get: vi.fn() }, apiRequest: vi.fn() }));
vi.mock("@/lib/http/api-client", () => ({ api, apiRequest }));

const createdAt = "2026-01-01T10:00:00.000Z";
const proposal = approvalFromFrame({
  actionId: "proposal", toolCallId: "call", actionType: "execute_command", actionName: "Inspect",
  riskLevel: "low", effectiveRisk: "low", params: { command: "df -h" }, createdAt,
});

afterEach(() => {
  vi.useRealTimers();
  vi.resetAllMocks();
});

it("shows the server's date and elapsed time and replaces confirmation after 24 hours without reopening", () => {
  vi.useFakeTimers();
  vi.setSystemTime(new Date("2026-01-02T09:59:59.000Z"));
  const onDecide = vi.fn();
  const [card] = mergePendingApprovals([{ ...proposal, createdAt: undefined }], [proposal]);
  render(<AiToolApprovalCard approval={card!} busy={false} onDecide={onDecide} />);
  expect(screen.getByText(/提出于/)).toHaveTextContent(formatDateTime(createdAt, "zh"));
  expect(screen.getByText(/提出于/)).toHaveTextContent(/23.*小时前/);
  expect(screen.getByRole("button", { name: /确认/ })).toBeEnabled();
  act(() => vi.advanceTimersByTime(1001));
  expect(screen.queryByRole("button", { name: /确认/ })).not.toBeInTheDocument();
  expect(screen.getByText(/已超过 24 小时/)).toBeVisible();
  fireEvent.click(screen.getByRole("button", { name: "重新检查" }));
  expect(onDecide).toHaveBeenCalledWith(card, "recheck");
  fireEvent.click(screen.getByRole("button", { name: "拒绝" }));
  expect(onDecide).toHaveBeenLastCalledWith(card, "reject");
});

it("requests a fresh manual assessment only after the old proposal has been rejected", async () => {
  api.patch.mockRejectedValueOnce(new Error("conflict")).mockResolvedValueOnce({ action: { status: "REJECTED" } });
  api.get.mockResolvedValue({ conversation: { messages: [] } });
  apiRequest.mockResolvedValue(new Response('data: {"type":"done"}\n\n'));
  const { result } = renderHook(() => useAiChatStream({
    activeConvId: "chat", activeConv: null, setMessages: vi.fn(), addToast: vi.fn(), refreshConversations: vi.fn(),
  }));
  await act(() => result.current.recheckApproval(proposal));
  expect(apiRequest).not.toHaveBeenCalled();
  await act(() => result.current.recheckApproval(proposal));
  // Set aside because it expired, not declined by the owner; the request names the action and its command.
  expect(api.patch).toHaveBeenLastCalledWith("/api/ai/hosted-actions/proposal", { action: "reject", reason: "已过期，已请 AI 重新评估" });
  expect(apiRequest).toHaveBeenCalledTimes(1);
  const sent = JSON.parse(apiRequest.mock.calls[0]![1].body);
  expect(sent).toMatchObject({ conversationId: "chat", requireManualApproval: true, content: expect.stringContaining("已过期的“执行命令”提议：df -h。") });
  expect(sent.content).not.toContain("proposal");
});
