/**
 * Round 3 (Opus Panel B, Half B adversarial re-audit) regression tests.
 *
 * 1. The ITSM custom-header schema (Round 2) and the Telegram bot token check
 *    refuse with sentences that must be in the zh schema-copy catalog, or the
 *    `schema-copy` gate fails and Chinese pages show English refusals.
 * 2. Deployment rollback eligibility: once retention prunes a run's command
 *    (DeploymentRun.commandRequest is SetNull), a settled COMPLETED run stays
 *    rollbackable; a FAILED run without its command is still refused.
 *    (Service-level coverage lives in src/lib/deployment/__tests__/service.test.ts.)
 */
import { describe, expect, it, vi } from "vitest";

vi.mock("@/lib/db", () => ({ prisma: {} }));
import { canRollbackSourceCommand } from "@/lib/deployment/service";

describe("Round 3 Half-B: deployment rollback after command retention", () => {
  it("keeps a settled COMPLETED run rollbackable once its command is pruned", () => {
    expect(canRollbackSourceCommand(null, "COMPLETED")).toBe(true);
  });

  it("never trusts a cached FAILED/active status without the command", () => {
    for (const status of ["FAILED", "PENDING", "APPROVED", "RUNNING", "CANCELLED", "REJECTED"]) {
      expect(canRollbackSourceCommand(null, status)).toBe(false);
    }
    expect(canRollbackSourceCommand(null)).toBe(false);
  });

  it("keeps the command authoritative when it still exists", () => {
    expect(canRollbackSourceCommand({ status: "COMPLETED" }, "RUNNING")).toBe(true);
    expect(canRollbackSourceCommand({ status: "FAILED" }, "FAILED")).toBe(true);
    for (const status of ["PENDING_APPROVAL", "APPROVED", "RUNNING", "CANCELLING", "CANCELLED", "REJECTED"]) {
      expect(canRollbackSourceCommand({ status }, "COMPLETED")).toBe(false);
    }
  });
});
