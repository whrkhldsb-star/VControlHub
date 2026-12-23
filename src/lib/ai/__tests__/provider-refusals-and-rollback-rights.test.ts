import { readFileSync } from "node:fs";
import path from "node:path";
import { beforeEach, describe, expect, it, vi } from "vitest";

const db = vi.hoisted(() => {
  const model = () => ({
    findFirst: vi.fn(), findMany: vi.fn(), findUnique: vi.fn(), count: vi.fn(), deleteMany: vi.fn(),
    updateMany: vi.fn(), update: vi.fn(), create: vi.fn(), createMany: vi.fn(), upsert: vi.fn(),
  });
  return {
    $transaction: vi.fn(), $queryRaw: vi.fn(), $executeRaw: vi.fn(),
    aiConversation: model(), aiHostedAction: model(), aiMessage: model(), aiProvider: model(), server: model(),
    knowledgeBase: model(), knowledgeDocument: model(), knowledgeChunk: model(), setting: model(),
    approvalPolicyOverride: model(), team: model(),
  };
});
const transport = vi.hoisted(() => ({ run: vi.fn() }));

vi.mock("@/lib/db", () => ({ prisma: db, isUniqueViolation: () => false }));
vi.mock("@/lib/command/direct-channel", () => ({ runDirectServerCommand: transport.run }));
vi.mock("@/lib/command/service", () => ({ createCommandRequest: vi.fn(), cancelCommandRequest: vi.fn() }));
vi.mock("@/lib/auth/audit-log", () => ({ auditUserAction: vi.fn(), auditSystemAction: vi.fn() }));
vi.mock("@/lib/playbook/service", () => ({ assertPlaybookCommandStepsInScope: vi.fn(), runPlaybook: vi.fn(), reconcileTerminalPlaybookJobs: vi.fn() }));
vi.mock("@/lib/scheduled-task/service", () => ({ listScheduledTasks: vi.fn(), createScheduledTask: vi.fn(), computeNextRun: vi.fn() }));
import { providerHttpErrorMessage } from "@/lib/ai/chat-failure-text";
import { mayRollbackOthersConfigChange } from "@/lib/ai/hosted-config-rollback";
import { AiProviderHttpError, sanitizeProviderErrorDetail } from "@/lib/ai/provider-errors";
import { en as aiEn, zh as aiZh } from "@/lib/i18n/dictionaries/ai";
import { en as apiEn, zh as apiZh } from "@/lib/i18n/dictionaries/ai-chat-api";

beforeEach(() => {
  vi.resetAllMocks();
});

/* ── Polish ─────────────────────────────────────────────────────────── */

describe("polish", () => {
  it("strips null optional arguments before a tool call is validated", () => {
    const service = readFileSync(path.resolve(process.cwd(), "src/lib/ai/hosted-proposals.ts"), "utf8");
    expect(service).toMatch(/Object\.entries\(input\.args\)\.filter\(\(\[key, value\]\) => value !== null \|\| required\.includes\(key\)\)/);
    // A required argument that is null is still refused (it is kept, and fails the type check).
    expect(service).toMatch(/required\.some\(\(key\) => !Object\.hasOwn\(callArgs, key\)\)/);
  });

  describe("the provider's reason for refusing a request", () => {
    it("directs a missing chat endpoint to the address and interface settings", () => {
      const error = new AiProviderHttpError("request rejected", 404, '{"error":{"message":"No such endpoint"}}', null);
      expect(providerHttpErrorMessage(error, "zh")).toMatch(/Base URL.*接口类型/);
      expect(providerHttpErrorMessage(error, "en")).toMatch(/Base URL.*provider type/);
    });

    it("is shown for a request error, sanitized and bounded", () => {
      const body = JSON.stringify({ error: { message: "The model `gpt-9` does not exist or you do not have access to it.", type: "invalid_request_error" } });
      const error = new AiProviderHttpError("x", 404, body, null);
      expect(error).toMatchObject({ failureKind: "request", requestReason: "model_not_found", detail: "The model `gpt-9` does not exist or you do not have access to it." });
      // An unknown model is told apart from other refusals, and the provider's own words still follow.
      expect(providerHttpErrorMessage(error, "en")).toBe("The AI provider does not know this model, or this API key may not use it (404): choose another model in the conversation settings, or check the model name with Fetch models in provider management. The provider said: The model `gpt-9` does not exist or you do not have access to it.");
      expect(providerHttpErrorMessage(error, "zh")).toContain("服务商返回：The model `gpt-9`");
    });

    it("never carries keys, long token-like runs, markup or control characters", () => {
      expect(sanitizeProviderErrorDetail(JSON.stringify({ error: { message: "Incorrect API key provided: sk-proj-abcdefghijklmnopqrstuvwxyz123456. Authorization: Bearer abcdefghijklmnop1234" } })))
        .toBe("Incorrect API key provided: [REDACTED_TOKEN]. Authorization: Bearer [REDACTED]");
      expect(sanitizeProviderErrorDetail(JSON.stringify({ message: `trace ${"A1b2C3d4".repeat(8)} end` }))).toBe("trace [REDACTED] end");
      expect(sanitizeProviderErrorDetail("<html><body>502 Bad Gateway</body></html>")).toBeNull();
      expect(sanitizeProviderErrorDetail("")).toBeNull();
      expect(sanitizeProviderErrorDetail(JSON.stringify({ error: "context\nlength\texceeded" }))).toBe("context length exceeded");
      expect(sanitizeProviderErrorDetail(JSON.stringify({ error: { message: "x".repeat(20) + " word".repeat(200) } }))!.length).toBeLessThanOrEqual(301);
      expect(sanitizeProviderErrorDetail("maximum context length is 8192 tokens")).toBe("maximum context length is 8192 tokens");
    });

    it("is not carried for access, quota, rate-limit or upstream failures", () => {
      const diagnostic = JSON.stringify({ error: { message: "internal diagnostic for tenant 42" } });
      for (const [status, kind] of [[401, "access"], [403, "access"], [429, "rate_limit"], [500, "upstream"], [504, "upstream"]] as const) {
        const error = new AiProviderHttpError("x", status, diagnostic, null);
        expect(error).toMatchObject({ failureKind: kind, detail: null });
        expect(providerHttpErrorMessage(error, "en")).not.toContain("diagnostic");
        expect(providerHttpErrorMessage(error, "en")).toContain(`(${status})`);
      }
      expect(new AiProviderHttpError("x", 400, JSON.stringify({ error: { message: "insufficient_quota: add credit" } }), null)).toMatchObject({ failureKind: "quota", detail: null });
    });
  });

  it("lets an approver or administrator who may manage servers roll back another requester's config change", () => {
    const base = { userId: "u2", roles: [] as never[], currentTeamId: "team-1" };
    expect(mayRollbackOthersConfigChange({ ...base, permissions: ["server:write", "command:approve"] })).toBe(true);
    // A platform administrator (team:manage belongs to the admin role alone).
    expect(mayRollbackOthersConfigChange({ userId: "u3", roles: ["admin"], currentTeamId: null })).toBe(true);
    // Without the right to manage servers, or without a reviewing role: only one's own.
    expect(mayRollbackOthersConfigChange({ ...base, permissions: ["command:approve", "server:ssh"] })).toBe(false);
    expect(mayRollbackOthersConfigChange({ ...base, permissions: ["server:write", "server:ssh", "command:create"] })).toBe(false);
    const rollback = readFileSync(path.resolve(process.cwd(), "src/lib/ai/hosted-config-rollback.ts"), "utf8");
    expect(rollback).toMatch(/const requesterScope = mayRollbackOthersConfigChange\(session\) \? \{\} : \{ requesterId: session\.userId \};/);
    expect(rollback).toMatch(/where: \{ id: sourceActionId, \.\.\.requesterScope, \.\.\.actionScope \}/);
  });

  it("keeps every new server sentence in both languages", () => {
    const added = Object.keys(apiEn).filter((key) => /configPatch|configContent|configTruncation|providerError|knowledge|automationRunAt/.test(key));
    expect(added.length).toBeGreaterThanOrEqual(20);
    for (const key of added) expect(apiZh[key], key).toBeTruthy();
    expect(Object.keys(apiZh).sort()).toEqual(Object.keys(apiEn).sort());
    expect(Object.keys(aiZh).sort()).toEqual(Object.keys(aiEn).sort());
  });
});
