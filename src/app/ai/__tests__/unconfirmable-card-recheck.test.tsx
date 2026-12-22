import { act, fireEvent, screen } from "@testing-library/react";
import { afterEach, expect, it, vi } from "vitest";
import { renderHookWithI18n as renderHook, renderWithI18n as render } from "@/lib/i18n/__tests__/test-helpers";
import { ApiError } from "@/lib/http/api-client-error";
import { AiToolApprovalCard } from "../ai-tool-approval-card";
import { approvalFromFrame, useAiChatStream } from "../hooks/use-ai-chat-stream";

const { api, apiRequest } = vi.hoisted(() => ({ api: { patch: vi.fn(), get: vi.fn() }, apiRequest: vi.fn() }));
vi.mock("@/lib/http/api-client", () => ({ api, apiRequest }));

// A card proposed before reviews were recorded (or whose review no longer matches) is refused with its own code.
const proposal = approvalFromFrame({
  actionId: "old-card", toolCallId: "call", actionType: "execute_command", actionName: "Execute command",
  riskLevel: "high", effectiveRisk: "high", params: { command: "rm -rf /srv/app-old" }, createdAt: new Date().toISOString(),
});
const unverifiable = new ApiError(422, { code: "PRECONDITION_FAILED", message: "What was reviewed can no longer be checked" });

afterEach(() => vi.resetAllMocks());

function setup() {
  api.get.mockResolvedValue({ conversation: { messages: [] } });
  apiRequest.mockResolvedValue(new Response('data: {"type":"done"}\n\n'));
  const addToast = vi.fn();
  const view = renderHook(() => useAiChatStream({
    activeConvId: "chat", activeConv: null, setMessages: vi.fn(), addToast, refreshConversations: vi.fn(),
  }));
  return { ...view, addToast };
}

it("turns a card the server will not confirm into an explanation and a recheck, without a toast", async () => {
  api.patch.mockRejectedValueOnce(unverifiable);
  const { result, addToast } = setup();
  await act(() => result.current.decideApproval(proposal, "confirm"));
  expect(addToast).not.toHaveBeenCalled();
  expect(result.current.unconfirmableIds.has("old-card")).toBe(true);

  const onDecide = vi.fn();
  render(<AiToolApprovalCard approval={{ ...proposal, unconfirmable: true }} busy={false} onDecide={onDecide} />);
  expect(screen.getByText(/这条提议无法再确认/)).toBeVisible();
  expect(screen.queryByRole("button", { name: /确认/ })).not.toBeInTheDocument();
  expect(screen.queryByRole("button", { name: /编辑/ })).not.toBeInTheDocument();
  fireEvent.click(screen.getByRole("button", { name: "重新检查" }));
  expect(onDecide).toHaveBeenCalledWith(expect.objectContaining({ actionId: "old-card" }), "recheck");
});

it("sets such a card aside for that reason and asks for the action again by its command", async () => {
  api.patch.mockResolvedValueOnce({ action: { status: "REJECTED" } });
  const { result } = setup();
  await act(() => result.current.recheckApproval({ ...proposal, unconfirmable: true }));
  expect(api.patch).toHaveBeenCalledExactlyOnceWith("/api/ai/hosted-actions/old-card", { action: "reject", reason: "审查内容已无法核对，已请 AI 重新评估" });
  const sent = JSON.parse(apiRequest.mock.calls[0]![1].body);
  expect(sent).toMatchObject({ requireManualApproval: true, content: expect.stringContaining("之前的“执行命令”提议（rm -rf /srv/app-old）已无法确认") });
});

it("still says why another refusal happened", async () => {
  api.patch.mockRejectedValueOnce(new ApiError(422, { code: "BUSINESS_RULE_FAILED", message: "The target servers changed" }));
  const { result, addToast } = setup();
  await act(() => result.current.decideApproval(proposal, "confirm"));
  expect(addToast).toHaveBeenCalledWith("error", "The target servers changed");
  expect(result.current.unconfirmableIds.size).toBe(0);
});
