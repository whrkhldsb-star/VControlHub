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
