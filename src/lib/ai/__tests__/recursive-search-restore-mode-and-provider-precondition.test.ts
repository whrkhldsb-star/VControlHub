/**
 * Workstream W4 — Fresh Full Audit Shard 2 (+ Opus R9 P2-1) regression tests.
 *
 * R9-1  run_playbook local scope refusals are non-disclosing (later cards stay visible, /continue works).
 * P1-1  a playbook edited after its proposal never runs: definition digest compared under the queue lock.
 * P1-2  a reviewed command never runs on a repointed server: endpoint fingerprints re-read FOR SHARE.
 * P1-3  playbooks and schedule resumes honour the strictest PLAN_ONLY ceiling of their real targets.
 * P1-4  playbook risk is classified on the rendered commands, per target operating system.
 * P1-5  one action-aware predicate: remote output/previews need read AND connect.
 * P1-6  replayed history / knowledge is re-authorized before submission, persistence and release.
 * P1-7  replies record their sources; later turns and pages re-check them (legacy replies fail closed).
 * P1-8  another author's template bodies are blanked, never materialized, and re-projected on replay.
 * P1-9  recursive search prunes every protected tree and checks each file before reading it.
 * P2-1  partially visible results are rebuilt from an allowlist (no command copy, recomputed totals).
 * P2-2  a withheld action/reply withholds its call's arguments too.
 * P2-3  pre-card errors are bound to their servers (inventory vs probe facts); unbound errors become generic.
 * P2-4  another creator's schedule lastResult is withheld (and re-projected on replay).
 * P2-5  approval requires the critical acknowledgement on every branch, before any claim.
 * P2-6  the 6-mutation budget is counted durably against the real user turn.
 * P2-7  a protected file is restored with 0600, never the backup's original mode.
 * P2-8  decision/rollback responses go through the live-authorized projection (receipts for others' cards).
 * P2-9  pinned servers are disclosed only while readable; the stored set still scopes execution.
 * P2-10 a key-only provider update needs (and atomically checks) the endpoint precondition.
 * P2-11 rejecting a card settles it, and legacy rejected rows no longer block /continue.
 * P2-12 a schedule-resume card freezes the reviewed revision and approval mode.
 */
import { spawnSync } from "node:child_process";
import { mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { beforeEach, describe, expect, it, vi } from "vitest";

const mocks = vi.hoisted(() => ({
  sendChatRequest: vi.fn(),
  buildKnowledgeContextForPrompt: vi.fn(),
  createMessage: vi.fn(),
  claimContinuationGeneration: vi.fn(),
  assertPlaybookCommandStepsInScope: vi.fn(),
  createCommandRequest: vi.fn(),
  auditUserAction: vi.fn(),
  runHostedServerCommand: vi.fn(),
  listScheduledTasks: vi.fn(),
  enqueueJob: vi.fn(),
  loadJobOwnerSession: vi.fn(),
  prisma: {
    aiConversation: { findFirst: vi.fn(), findMany: vi.fn(), create: vi.fn(), update: vi.fn() },
    aiHostedAction: {
      findMany: vi.fn(), findFirst: vi.fn(), findUnique: vi.fn(), findUniqueOrThrow: vi.fn(),
      create: vi.fn(), update: vi.fn(), updateMany: vi.fn(), count: vi.fn(),
    },
    aiMessage: { create: vi.fn(), upsert: vi.fn(), deleteMany: vi.fn(), updateMany: vi.fn(), findMany: vi.fn(), findFirst: vi.fn(), update: vi.fn(), count: vi.fn() },
    aiProvider: { findFirst: vi.fn(), updateMany: vi.fn(), findUnique: vi.fn() },
    server: { findFirst: vi.fn(), findMany: vi.fn(), count: vi.fn() },
    playbook: { findFirst: vi.fn(), findMany: vi.fn() },
    playbookRun: { findFirst: vi.fn(), findUnique: vi.fn(), updateMany: vi.fn(), create: vi.fn(), update: vi.fn() },
    scheduledTask: { findFirst: vi.fn(), findUnique: vi.fn(), updateMany: vi.fn() },
    commandRequest: { findUnique: vi.fn(), findFirst: vi.fn() },
    commandTemplate: { findFirst: vi.fn() },
    knowledgeBase: { findMany: vi.fn() },
    setting: { findMany: vi.fn(), findUnique: vi.fn() },
    approvalPolicyOverride: { findMany: vi.fn() },
    runtimeSetting: { findUnique: vi.fn() },
    $queryRaw: vi.fn(),
    $executeRaw: vi.fn(),
    $transaction: vi.fn(),
  },
}));

vi.mock("@/lib/db", () => ({ prisma: mocks.prisma, isUniqueViolation: () => false }));
vi.mock("@/lib/ai/hosted-transport", () => ({ runHostedServerCommand: mocks.runHostedServerCommand }));
vi.mock("@/lib/audit/service", () => ({ auditUserAction: mocks.auditUserAction, auditSystemAction: vi.fn() }));
vi.mock("@/lib/api-token/authorization", async (importOriginal) => ({
  ...await importOriginal<typeof import("@/lib/api-token/authorization")>(),
  loadJobOwnerSession: mocks.loadJobOwnerSession,
}));
import { buildCommand } from "@/lib/ai/hosted-command-builder";
import { updateProviderSchema } from "@/lib/ai/schema";
import { updateProvider } from "@/lib/ai/service-crud";

const conversationRow = { hostingEnabled: true, automationMode: "ASSISTED", automationModeExpiresAt: null, pinnedServerIds: [] };

beforeEach(() => {
  vi.resetAllMocks();
  mocks.prisma.$transaction.mockImplementation(async (write: (tx: typeof mocks.prisma) => unknown) => write(mocks.prisma));
  mocks.prisma.$queryRaw.mockResolvedValue([conversationRow]);
  mocks.prisma.$executeRaw.mockResolvedValue(1);
  mocks.prisma.setting.findMany.mockResolvedValue([]);
  mocks.prisma.approvalPolicyOverride.findMany.mockResolvedValue([]);
  mocks.prisma.aiHostedAction.findMany.mockResolvedValue([]);
  mocks.prisma.aiHostedAction.updateMany.mockResolvedValue({ count: 1 });
  mocks.prisma.aiHostedAction.count.mockResolvedValue(0);
  mocks.prisma.aiMessage.findMany.mockResolvedValue([]);
  mocks.prisma.aiMessage.updateMany.mockResolvedValue({ count: 1 });
  mocks.prisma.knowledgeBase.findMany.mockResolvedValue([]);
  mocks.prisma.server.findMany.mockResolvedValue([]);
  mocks.prisma.server.count.mockResolvedValue(1);
  mocks.buildKnowledgeContextForPrompt.mockResolvedValue({ context: "", hits: [] });
  mocks.assertPlaybookCommandStepsInScope.mockResolvedValue(undefined);
});

/* ── P1-9 ───────────────────────────────────────────────────────────── */

describe("P1-9 recursive search prunes protected trees and checks every file before reading", () => {
  it("prunes every SENSITIVE_SYSTEM_PATHS tree by full path and re-checks each opened descriptor", () => {
    const command = buildCommand("search_files", { path: "/", query: "password", filePattern: "*" })!;
    expect(command).not.toContain("grep -r");
    expect(command).toContain("opt\\/vcontrolhub-agent");
    expect(command).toContain("var\\/backups\\/vcontrolhub-config");
    expect(command).toContain("dirs[:]=sorted(x for x in dirs if not bad(");
    expect(command).toContain("bad(os.readlink(\"/proc/self/fd/\"+str(fd)),False)");
    expect(command).toContain("os.O_NOFOLLOW");
    expect(buildCommand("search_files", { path: "/opt/vcontrolhub-agent", query: "x" })).toBeNull();
    expect(buildCommand("search_files", { path: "/var/backups/vcontrolhub-config", query: "x" })).toBeNull();
  });

  it.skipIf(process.platform !== "linux")("returns only allowed matches from a real tree", () => {
    const dir = mkdtempSync(join(tmpdir(), "w4-search-"));
    try {
      mkdirSync(join(dir, "secrets"));
      writeFileSync(join(dir, "secrets", "x.txt"), "needle\n");
      writeFileSync(join(dir, "app.env"), "needle\n");
      writeFileSync(join(dir, "ok.txt"), "needle here\n");
      const result = spawnSync("sh", ["-c", buildCommand("search_files", { path: dir, query: "needle" })!], { encoding: "utf8" });
      expect(result.status).toBe(0);
      expect(result.stdout.trim()).toBe(`${dir}/ok.txt:1:needle here`);
    } finally {
      rmSync(dir, { recursive: true, force: true });
    }
  });
});

/* ── P2-7 ───────────────────────────────────────────────────────────── */

describe("P2-7 a protected file is restored with 0600", () => {
  it("passes the server-side classification and enforces 0600 for protected files", () => {
    const words = (command: string) => command.split(" ").slice(-5);
    expect(words(buildCommand("rollback_config", { configPath: "/srv/app/.env", backupId: "cfg_0123456789abcdef", force: true })!).at(-1)).toBe("1");
    const standard = buildCommand("rollback_config", { configPath: "/etc/nginx/nginx.conf", backupId: "cfg_0123456789abcdef", force: true })!;
    expect(words(standard).at(-1)).toBe("0");
    expect(standard).toContain('0o600 if prot or meta.get("protected") is True else mode&0o7777');
  });
});

/* ── P2-10 ──────────────────────────────────────────────────────────── */

describe("P2-10 a key-only provider update carries and checks its endpoint precondition", () => {
  it("rejects a missing precondition in the schema and the service, and guards the conditional write", async () => {
    expect(updateProviderSchema.safeParse({ apiKey: "sk-new" }).success).toBe(false);
    expect(updateProviderSchema.safeParse({ apiKey: "sk-new", expectedEndpoint: { type: "OPENAI", baseUrl: "https://api.openai.com/v1" } }).success).toBe(true);
    expect(updateProviderSchema.safeParse({ apiKey: "sk-new", baseUrl: "https://api.openai.com/v1" }).success).toBe(true);
    const current = { type: "OPENAI", baseUrl: "https://api.openai.com/v1", apiKey: "old" };
    mocks.prisma.aiProvider.findFirst.mockResolvedValue(current);
    await expect(updateProvider("p1", "u1", { apiKey: "sk-new" })).rejects.toMatchObject({ code: "CONFLICT" });
    expect(mocks.prisma.aiProvider.updateMany).not.toHaveBeenCalled();
    await expect(updateProvider("p1", "u1", { apiKey: "sk-new", expectedEndpoint: { type: "OPENAI", baseUrl: "https://evil.example.test/v1" } }))
      .rejects.toMatchObject({ code: "CONFLICT" });
    mocks.prisma.aiProvider.updateMany.mockResolvedValue({ count: 1 });
    await updateProvider("p1", "u1", { apiKey: "sk-new", expectedEndpoint: { type: "OPENAI", baseUrl: "https://api.openai.com/v1" } });
    expect(mocks.prisma.aiProvider.updateMany).toHaveBeenCalledWith(expect.objectContaining({
      where: { id: "p1", createdBy: "u1", type: "OPENAI", baseUrl: "https://api.openai.com/v1", apiKey: "old" },
    }));
    const panel = readFileSync(join(process.cwd(), "src/app/ai/ai-provider-panel.tsx"), "utf8");
    expect(panel).toContain("expectedEndpoint: { type: original.type, baseUrl: original.baseUrl ?? \"\" }");
  });
});
