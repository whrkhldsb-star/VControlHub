import { fireEvent, screen, within } from "@testing-library/react";
import { afterEach, expect, it, vi } from "vitest";
import { renderWithI18n as render } from "@/lib/i18n/__tests__/test-helpers";
import { AiMessageList } from "../ai-message-list";

afterEach(() => vi.unstubAllGlobals());

it("keeps the phone decision buttons outside the scroll body and reopens a folded proposal", () => {
  vi.stubGlobal("matchMedia", () => ({ matches: true, addEventListener: vi.fn(), removeEventListener: vi.fn() }));
  const approval = {
    toolCallId: "call", actionId: "first", actionType: "execute_command", actionName: "Inspect",
    riskLevel: "medium", effectiveRisk: "medium", params: { command: "df -h" },
    server: { name: "archive-".repeat(10), host: "192.0.2.1" },
  };
  const onApproval = vi.fn();
  render(<AiMessageList messages={[]} streaming={false} streamContent="" streamReasoning=""
    pendingApprovals={[approval, { ...approval, actionId: "second", params: { command: "uptime" } }]}
    approvalBusyById={{}} onApproval={onApproval} onDrop={vi.fn()} onDragOver={vi.fn()}
    currentModelCaps={{ vision: false, document: false, audio: false, video: false }} />);
  const sheet = within(screen.getByRole("dialog", { name: "待审批操作" }));
  const command = sheet.getByText("df -h");
  expect(command).toBeVisible();
  const scrollBody = command.closest(".overflow-y-auto");
  expect(scrollBody).toHaveTextContent(approval.server.name);
  expect(scrollBody).toHaveTextContent(approval.server.host);
  expect(scrollBody).not.toContainElement(sheet.getByRole("button", { name: "拒绝" }));
  expect(scrollBody).not.toContainElement(sheet.getByRole("button", { name: /确认|审批/ }));
  fireEvent.change(sheet.getByRole("combobox"), { target: { value: "second" } });
  fireEvent.click(sheet.getByRole("button", { name: "拒绝" }));
  expect(onApproval).toHaveBeenCalledWith(expect.objectContaining({ actionId: "second" }), "reject");
  fireEvent.click(sheet.getByRole("button", { name: "关闭" }));
  expect(screen.queryByRole("dialog")).not.toBeInTheDocument();
  fireEvent.click(screen.getByRole("button", { name: /待审批操作/ }));
  expect(screen.getByRole("dialog")).toBeVisible();
});
