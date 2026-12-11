import { beforeEach, describe, expect, it, vi } from "vitest";

const prismaMock = vi.hoisted(() => ({
  $transaction: vi.fn(),
  $queryRaw: vi.fn(),
  aiConversation: { findFirst: vi.fn() },
  server: { findMany: vi.fn() },
  aiHostedAction: {
    findFirst: vi.fn(),
    findMany: vi.fn(),
    updateMany: vi.fn(),
  },
  commandRequest: {
    findUnique: vi.fn(),
    findFirst: vi.fn(),
    findMany: vi.fn(),
  },
  commandTarget: {
    findMany: vi.fn(),
  },
  aiMessage: {
    upsert: vi.fn(),
    updateMany: vi.fn(),
  },
  setting: {
    findMany: vi.fn(),
  },
}));
import { toolExecutionStepUpdate } from "@/app/ai/hooks/use-ai-chat-stream";

describe("R19 Phase 4 review hardening", () => {
  beforeEach(() => {
    vi.clearAllMocks();
    prismaMock.$transaction.mockImplementation(async (fn: (tx: typeof prismaMock) => unknown) => fn(prismaMock));
  });

  it("maps tool_execution awaiting_review frames to awaiting state instead of running (Astra P2-1)", () => {
    const update = toolExecutionStepUpdate({
      toolCallId: "tc_review",
      actionId: "act_review",
      commandRequestId: "cmd_review",
      phase: "awaiting_review",
      effectiveRisk: "high",
      decisionSource: "AI_MODE_AUTO",
    });
    expect(update).toEqual({
      toolCallId: "tc_review",
      auto: true,
      phase: "awaiting_review",
      state: "awaiting",
      actionId: "act_review",
      commandRequestId: "cmd_review",
      riskLevel: "high",
      decisionSource: "AI_MODE_AUTO",
    });
  });
});
