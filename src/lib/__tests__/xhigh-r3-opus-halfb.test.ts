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

import { createItsmConnectionSchema } from "@/lib/itsm/schema";
import { isSchemaSentence, localizeSchemaMessage } from "@/lib/i18n/schema-copy";
import { canRollbackSourceCommand } from "@/lib/deployment/service";

function firstIssueMessage(input: unknown): string {
  const parsed = createItsmConnectionSchema.safeParse(input);
  expect(parsed.success).toBe(false);
  return parsed.success ? "" : parsed.error.issues[0]!.message;
}

describe("Round 3 Half-B: ITSM schema refusals are localized", () => {
  const base = { name: "hook", provider: "generic_webhook", direction: "outbound", credentials: {} };

  it.each([
    ["a forbidden header", { headers: { Cookie: "a=b" } }, "Invalid or forbidden custom header"],
    ["a CRLF header value", { headers: { "X-Test": "a\r\nInjected: 1" } }, "Invalid or forbidden custom header"],
    ["more than 20 headers", { headers: Object.fromEntries(Array.from({ length: 21 }, (_, i) => [`X-H${i}`, "v"])) }, "At most 20 custom headers are allowed"],
  ])("refuses %s with a catalogued sentence", (_label, extra, sentence) => {
    const message = firstIssueMessage({ ...base, config: { webhookUrl: "https://hooks.example.com/x", ...extra } });
    expect(message).toBe(sentence);
    expect(isSchemaSentence(message)).toBe(true);
    expect(localizeSchemaMessage(message, "zh")).toMatch(/[一-鿿]/);
    expect(localizeSchemaMessage(message, "en")).toBe(sentence);
  });

  it("localizes the Telegram bot token refusal", () => {
    const message = firstIssueMessage({ ...base, provider: "telegram", credentials: { botToken: "bad token!" }, config: { chatId: "1" } });
    expect(message).toBe("Invalid Telegram bot token");
    expect(localizeSchemaMessage(message, "zh")).toBe("Telegram 机器人令牌无效");
  });
});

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
