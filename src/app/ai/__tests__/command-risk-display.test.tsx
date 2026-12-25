import { fireEvent, screen } from "@testing-library/react";
import { describe, expect, it, vi } from "vitest";

import { classifyCommandRisk } from "@/lib/command/risk-classifier";
import { renderWithI18n as render } from "@/lib/i18n/__tests__/test-helpers";
import { approvalRiskDisplay } from "../ai-automation-mode";
import { pendingApprovalsFromMessages } from "../ai-hosted-action-utils";
import { AiMessageActions } from "../ai-message-actions";
import { AiToolApprovalCard } from "../ai-tool-approval-card";
import type { HostedAction, Message } from "../ai-types";
import { approvalFromFrame, toolExecutionStepUpdate } from "../hooks/ai-stream-frames";

const proposal = approvalFromFrame({
  toolCallId: "tc", actionId: "a", actionType: "execute_command", actionName: "Execute command",
  riskLevel: "medium", effectiveRisk: "medium", riskReasons: ["low.readonly_inspect"],
  params: { command: "df -h", commandRisk: "low" },
});
const toolFloor = (level: string) => ({ level, note: "aiPage.approvalCard.toolFloor" });

/** A rollback of `.env`: the tool's own minimum is High, the protected file makes it Critical. */
const protectedRollback: HostedAction = {
  id: "r", conversationId: "conversation", messageId: "message", toolCallId: "tc-r", serverId: "srv",
  actionType: "rollback_config", actionName: "Roll back config file",
  params: JSON.stringify({ configPath: "/srv/app/.env", backupId: "backup-1", rollbackOf: "a", configProtected: true, commandRisk: "high" }),
  status: "PENDING_APPROVAL", riskLevel: "high", effectiveRisk: "critical", riskReasons: ["high.sensitive_path"], autoApproved: false,
  result: null, errorMessage: null, createdAt: new Date().toISOString(), approvedAt: null, executedAt: null, completedAt: null, server: null,
};

describe("the command risk and the assistant's tool floor", () => {
  it("shows the same risk as command review and explains the more restrictive automation rule", () => {
    render(<AiToolApprovalCard approval={proposal} busy={false} onDecide={vi.fn()} />);
    expect(screen.getByText("低风险")).toBeInTheDocument();
    expect(screen.getByText(/命令本身是低风险；.*按中风险处理/)).toBeInTheDocument();
    expect(proposal.effectiveRisk).toBe("medium");
    fireEvent.click(screen.getByRole("button", { name: "编辑命令" }));
    for (const [command, risk] of [["systemctl restart nginx", "中风险"], ["rm -rf /srv/app/old", "高风险"]] as const) {
      fireEvent.change(screen.getByRole("textbox"), { target: { value: command } });
      expect(screen.getByText(risk)).toBeInTheDocument();
      expect(screen.queryByText(/至少按/)).not.toBeInTheDocument();
    }
  });

  it("explains the same two levels in the saved receipt after automatic execution", () => {
    render(<AiMessageActions
      hostedActions={[{
        id: "a", conversationId: "conversation", messageId: "message", toolCallId: "tc", serverId: "srv",
        actionType: "execute_command", actionName: "Execute command", params: JSON.stringify(proposal.params),
        status: "COMPLETED", riskLevel: "medium", effectiveRisk: "medium", autoApproved: false, result: null,
        errorMessage: null, createdAt: "2026-11-28T00:00:00.000Z", approvedAt: null, executedAt: null,
        completedAt: null, server: null, decisionSource: "AI_MODE_AUTO",
      }]}
      trackedActions={{}} canReviewOwn={false} canCancel={false} cancel={vi.fn()} rollbackById={{}}
    />, { locale: "en" });
    expect(screen.getByText(/Risk.*Low/i)).toBeInTheDocument();
    // [F-18c] The badge's level and the floor are one statement, not two that disagree.
    expect(screen.getByText("The command itself is Low risk; this tool can run commands or change server settings, so the assistant treats it as Medium risk for automatic execution.")).toBeInTheDocument();
    // [F-18b] The card names the tool in words only, never by its internal name.
    expect(screen.queryByText("execute_command")).not.toBeInTheDocument();
  });

  it("names the protected file, not the tool, when the file raised the level", () => {
    const [restored] = pendingApprovalsFromMessages([{ hostedActions: [protectedRollback] } as unknown as Message]);
    render(<AiToolApprovalCard approval={restored!} busy={false} onDecide={vi.fn()} />);
    expect(screen.getByText("高风险")).toBeInTheDocument();
    expect(screen.getByText("命令本身是高风险；这是受保护的文件，AI 按严重风险处理此更改，并始终请你确认。")).toBeInTheDocument();
    expect(screen.queryByText(/至少按/)).not.toBeInTheDocument();
  });

  it("names the protected file in the saved receipt too", () => {
    render(<AiMessageActions
      hostedActions={[{ ...protectedRollback, status: "COMPLETED", decisionSource: "REQUESTER_CONFIRMED" }]}
      trackedActions={{}} canReviewOwn={false} canCancel={false} cancel={vi.fn()} rollbackById={{}}
    />, { locale: "en" });
    expect(screen.getByText(/Risk.*High/i)).toBeInTheDocument();
    expect(screen.getByText("The command itself is High risk; this is a protected file, so the assistant treats the change as Critical risk and always asks for your confirmation.")).toBeInTheDocument();
    expect(screen.queryByText(/at least/)).not.toBeInTheDocument();
  });

  it("explains an edited command with the tool's own minimum, not the original command's level", () => {
    const cleanup = approvalFromFrame({
      toolCallId: "tc-2", actionId: "b", actionType: "execute_command", actionName: "Execute command",
      riskLevel: "medium", effectiveRisk: "high", riskReasons: ["high.recursive_deletion"],
      params: { command: "rm -rf /srv/app/old", commandRisk: "high" },
    });
    render(<AiToolApprovalCard approval={cleanup} busy={false} onDecide={vi.fn()} />);
    expect(screen.queryByText(/至少按/)).not.toBeInTheDocument();
    fireEvent.click(screen.getByRole("button", { name: "编辑命令" }));
    fireEvent.change(screen.getByRole("textbox"), { target: { value: "df -h" } });
    expect(screen.getByText("低风险")).toBeInTheDocument();
    expect(screen.getByText(/命令本身是低风险；.*按中风险处理/)).toBeInTheDocument();
  });

  it("shows a card that does not record the command's own level at the level that governed it", () => {
    // Only the combined level and the classifier's reasons: the reasons are not read back into a level.
    const unclassified = { ...proposal, params: { command: "whoami" } };
    expect(approvalRiskDisplay(unclassified, null)).toEqual({ risk: "medium", floor: null });
    expect(approvalRiskDisplay({ ...unclassified, effectiveRisk: "critical" }, null)).toEqual({ risk: "critical", floor: null });
    // An edited command is classified again, and that level is the one shown.
    expect(approvalRiskDisplay({ ...unclassified, effectiveRisk: "high" }, classifyCommandRisk("df -h")))
      .toEqual({ risk: "low", floor: toolFloor("medium") });
  });

  it("uses the command classification in a running automatic step", () => {
    expect(toolExecutionStepUpdate({ toolCallId: "tc", phase: "running", commandRisk: "low", effectiveRisk: "medium" }))
      .toMatchObject({ riskLevel: "low" });
  });
});
