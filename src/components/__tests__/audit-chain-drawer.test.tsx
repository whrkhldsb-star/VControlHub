import { screen, waitFor } from "@testing-library/react";
import userEvent from "@testing-library/user-event";
import { beforeEach, describe, expect, it, vi } from "vitest";
import { renderWithI18n as render } from "@/lib/i18n/__tests__/test-helpers";
import { AuditChainDrawer } from "../audit-chain-drawer";
import { csrfFetch } from "@/lib/auth/csrf-client";
import type { AuditEvidenceChainDTO } from "@/lib/audit/chain-service";

vi.mock("@/lib/auth/csrf-client", () => ({
  csrfFetch: vi.fn(),
}));

const sampleChain: AuditEvidenceChainDTO = {
  commandRequestId: "cr-100",
  commandRequest: {
    id: "cr-100",
    title: "Update nginx config",
    command: "python3 -c '...'",
    commandHidden: false,
    reason: "Apply TLS hardening",
    status: "FAILED",
    origin: "AI_CHAT",
    riskLevel: "high",
    riskReasons: ["config_write"],
    decisionSource: "REVIEWER",
    policyEvidence: {
      v: 1,
      origin: "AI_CHAT",
      effectivePolicy: "always",
      overridden: true,
      degraded: false,
      platform: { command: "high_risk", ai: "high_risk", deploy: "high_risk", ceiling: "full_auto", allowCritical: false },
      effective: { command: "always", ai: "always", deploy: "always", ceiling: "confirm", allowCritical: false },
      rules: [{ id: "ovr-1", version: 1, scope: "customer", scopeKey: "team:team-1", teamId: "team-1", serverTag: null }],
      perTarget: [{ serverId: "srv-1", ruleIds: ["ovr-1"] }],
    },
    canaryFirst: true,
    maxConcurrency: 2,
    stopOnFailure: true,
    haltReason: "CANARY_FAILED",
    haltedAt: "2026-11-28T01:02:00.000Z",
    requester: { id: "u-1", username: "alice", displayName: "Alice" },
    createdAt: "2026-11-28T01:00:00.000Z",
    updatedAt: "2026-11-28T01:02:00.000Z",
  },
  aiOrigin: {
    actionId: "act-1",
    conversationId: "conv-1",
    actionType: "modify_config",
    actionName: "Update nginx.conf",
    status: "FAILED",
    riskLevel: "high",
    effectiveRisk: "high",
    decisionSource: "REVIEWER",
    modeAtDecision: "CONFIRM",
    createdAt: "2026-11-28T00:59:00.000Z",
    approvedAt: "2026-11-28T01:00:30.000Z",
    executedAt: "2026-11-28T01:01:00.000Z",
    completedAt: "2026-11-28T01:02:00.000Z",
    rollbackOf: null,
    configChange: {
      v: 1,
      path: "/etc/nginx/nginx.conf",
      protected: false,
      beforeSha256: "aaaa1111bbbb2222cccc3333",
      afterSha256: "dddd4444eeee5555ffff6666",
      backupId: "bak-001",
      status: "applied",
    },
    rollback: null,
    conversationVisible: false,
    conversationTitle: null,
    messages: [],
    paramsSummary: null,
  },
  approvals: {
    visible: true,
    count: 1,
    items: [
      {
        id: "app-1",
        approved: true,
        comment: "Looks safe for canary",
        createdAt: "2026-11-28T01:00:30.000Z",
        approver: { id: "u-2", username: "bob", displayName: "Bob" },
      },
    ],
  },
  targets: {
    totalCount: 3,
    hiddenTargetCount: 1,
    items: [
      {
        id: "tgt-1",
        dispatchOrder: 0,
        status: "FAILED",
        skipReason: null,
        executionChannel: "SSH",
        fallbackReason: null,
        outcomeUnknown: true,
        exitCode: 1,
        stdout: "AUTH_TOKEN=[REDACTED]",
        stderr: "nginx -t failed",
        startedAt: "2026-11-28T01:01:00.000Z",
        finishedAt: "2026-11-28T01:01:30.000Z",
        server: { id: "srv-1", name: "canary-node", host: "10.0.0.1", port: 22 },
      },
      {
        id: "tgt-2",
        dispatchOrder: 1,
        status: "CANCELLED",
        skipReason: "CANARY_FAILED",
        executionChannel: null,
        fallbackReason: null,
        outcomeUnknown: false,
        exitCode: null,
        stdout: null,
        stderr: null,
        startedAt: null,
        finishedAt: "2026-11-28T01:01:31.000Z",
        server: { id: "srv-2", name: "wave2-node", host: "10.0.0.2", port: 22 },
      },
    ],
  },
  executionLogs: [],
  auditLogs: [
    {
      id: "al-1",
      action: "command.submit",
      severity: "INFO",
      createdAt: "2026-11-28T01:00:00.000Z",
      actor: { id: "u-1", username: "alice", displayName: "Alice" },
      detail: { commandRequestId: "cr-100", status: "PENDING_APPROVAL" },
    },
  ],
  deployments: { runs: [], rollbacks: [] },
  tickets: [
    {
      id: "tk-1",
      ticketNo: "TK-42",
      title: "TLS maintenance",
      status: "OPEN",
      priority: "HIGH",
      createdAt: "2026-11-28T00:50:00.000Z",
    },
  ],
};

describe("AuditChainDrawer (R20 Item 6)", () => {
  beforeEach(() => {
    vi.clearAllMocks();
  });

  it("fetches and renders full correlated evidence chain with privacy notices and rollout halt badges", async () => {
    vi.mocked(csrfFetch).mockResolvedValueOnce({ chain: sampleChain });

    render(<AuditChainDrawer commandRequestId="cr-100" open onClose={vi.fn()} />);

    await waitFor(() => {
      expect(screen.getByText("Update nginx config")).toBeInTheDocument();
    });
    expect(csrfFetch).toHaveBeenCalledWith(
      "/api/audit/chain?commandRequestId=cr-100",
      expect.objectContaining({ signal: expect.any(AbortSignal) }),
    );
    expect(screen.getByText(/已命中分层审批策略覆盖/)).toBeInTheDocument();
    expect(screen.getByText(/AI 对话上下文与参数仅对会话发起人可见/)).toBeInTheDocument();
    expect(screen.getByText("/etc/nginx/nginx.conf")).toBeInTheDocument();
    expect(screen.getByText("bak-001")).toBeInTheDocument();
    expect(screen.getByText("Looks safe for canary")).toBeInTheDocument();
    expect(screen.getByText("canary-node")).toBeInTheDocument();
    expect(screen.getByText("AUTH_TOKEN=[REDACTED]")).toBeInTheDocument();
    expect(screen.getByText("远端结果未知")).toBeInTheDocument();
    expect(screen.getByText("未执行（金丝雀节点失败）")).toBeInTheDocument();
    expect(screen.getByText(/另有 1 个目标主机超出当前可见范围/)).toBeInTheDocument();
    expect(screen.getByText("TK-42 · TLS maintenance")).toBeInTheDocument();
  });

  it("shows error notice and allows retry when chain fetch fails", async () => {
    const user = userEvent.setup();
    vi.mocked(csrfFetch)
      .mockRejectedValueOnce(new Error("审计链不存在"))
      .mockResolvedValueOnce({ chain: sampleChain });

    render(<AuditChainDrawer commandRequestId="cr-404" open onClose={vi.fn()} />);

    expect(await screen.findByRole("alert")).toHaveTextContent("审计链不存在");
    await user.click(screen.getByRole("button", { name: "重试" }));
    await waitFor(() => {
      expect(screen.getByText("Update nginx config")).toBeInTheDocument();
    });
  });
});
