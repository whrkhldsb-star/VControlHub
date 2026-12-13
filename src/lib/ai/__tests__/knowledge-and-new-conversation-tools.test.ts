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
vi.mock("@/lib/ai/hosted-transport", () => ({ runHostedServerCommand: transport.run }));
vi.mock("@/lib/auth/audit-log", () => ({ auditUserAction: vi.fn(), auditSystemAction: vi.fn() }));
import { isKnowledgeUploadName } from "@/app/knowledge/knowledge-client";
import type { SessionPayload } from "@/lib/auth/session";
import {
  AUTOMATIC_RELEVANCE,
  createKnowledgeBase,
  ingestKnowledgeDocument,
  isRelevantKnowledgeMatch,
  SEARCH_RELEVANCE,
  tokenizeQuery,
  updateKnowledgeBase,
} from "@/lib/ai/knowledge";
import { createConversation } from "@/lib/ai/service-crud";
import { zh as apiZh } from "@/lib/i18n/dictionaries/ai-chat-api";

type Row = Record<string, unknown>;
const now = new Date("2026-12-08T06:05:09Z");
const operator: SessionPayload = {
  userId: "u1", username: "operator", roles: [], mustChangePassword: false, currentTeamId: "team-1",
  permissions: ["ai:chat", "server:read", "server:ssh", "command:create", "command:read", "command:execute"],
};

beforeEach(() => {
  vi.resetAllMocks();
});

/* ── S1-P2-9 ────────────────────────────────────────────────────────── */

describe("S1-P2-9 knowledge bases", () => {
  it("does not inject an excerpt that shares one incidental term with the question", () => {
    const backup = "postgresql 备份恢复流程：先校验 checksum，再执行 restore-db.sh";
    const question = "PostgreSQL 备份恢复怎么做";
    expect(isRelevantKnowledgeMatch(backup, question, tokenizeQuery(question), AUTOMATIC_RELEVANCE)).toBe(true);
    // "怎么" alone used to be enough.
    const unrelated = "今天午饭怎么安排：十二点在食堂集合";
    expect(isRelevantKnowledgeMatch(unrelated, question, tokenizeQuery(question), AUTOMATIC_RELEVANCE)).toBe(false);
    expect(isRelevantKnowledgeMatch(unrelated, question, tokenizeQuery(question), SEARCH_RELEVANCE)).toBe(false);
    // English: stop words are not terms, and one short shared word is not a match.
    expect(tokenizeQuery("How do I restart the nginx service on web-1?")).toEqual(["restart", "nginx", "service", "web"]);
    const english = "how to rotate the tls certificate of the load balancer";
    const ask = "how is the disk usage on db-2";
    expect(isRelevantKnowledgeMatch(english, ask, tokenizeQuery(ask), AUTOMATIC_RELEVANCE)).toBe(false);
    expect(isRelevantKnowledgeMatch("disk usage runbook: check df -h on db-2 first", ask, tokenizeQuery(ask), AUTOMATIC_RELEVANCE)).toBe(true);
    // The whole question appearing in a chunk is always a match.
    expect(isRelevantKnowledgeMatch("faq: vpn mtu", "vpn mtu", tokenizeQuery("vpn mtu"), AUTOMATIC_RELEVANCE)).toBe(true);
  });

  it("is stricter for automatic retrieval than for a search someone asked for", () => {
    const chunk = "nginx reload procedure for the edge proxies";
    const ask = "nginx upstream timeout tuning values production";
    expect(isRelevantKnowledgeMatch(chunk, ask, tokenizeQuery(ask), SEARCH_RELEVANCE)).toBe(false);
    const closer = "nginx upstream timeout: raise proxy_read_timeout";
    expect(isRelevantKnowledgeMatch(closer, ask, tokenizeQuery(ask), SEARCH_RELEVANCE)).toBe(true);
    expect(AUTOMATIC_RELEVANCE.minCoverage).toBeGreaterThan(SEARCH_RELEVANCE.minCoverage);
    expect(AUTOMATIC_RELEVANCE.minScore).toBeGreaterThan(SEARCH_RELEVANCE.minScore);
  });

  it("stores the same text once per base", async () => {
    db.knowledgeBase.findFirst.mockResolvedValue({ id: "kb-1", teamId: "team-1", isActive: true });
    const existing = { id: "doc-1", title: "Backup SOP", chunkCount: 3 };
    const tx = { $queryRaw: vi.fn(async () => [{ id: "kb-1" }]), knowledgeDocument: { findFirst: vi.fn(async () => existing), create: vi.fn() }, knowledgeChunk: { createMany: vi.fn() } };
    db.$transaction.mockImplementation(async (run: (client: typeof tx) => unknown) => run(tx));
    const result = await ingestKnowledgeDocument({ knowledgeBaseId: "kb-1", title: "Backup SOP (copy)", content: "Always verify the checksum.", session: operator });
    expect(result).toEqual({ document: existing, chunkCount: 3, duplicate: true });
    expect(tx.knowledgeDocument.findFirst).toHaveBeenCalledWith(expect.objectContaining({ where: { knowledgeBaseId: "kb-1", contentHash: expect.stringMatching(/^[0-9a-f]{64}$/) } }));
    expect(tx.knowledgeDocument.create).not.toHaveBeenCalled();
    expect(tx.knowledgeChunk.createMany).not.toHaveBeenCalled();
    // New text is still stored.
    tx.knowledgeDocument.findFirst.mockResolvedValue(null as never);
    tx.knowledgeDocument.create.mockResolvedValue({ id: "doc-2", title: "New" });
    expect(await ingestKnowledgeDocument({ knowledgeBaseId: "kb-1", title: "New", content: "Another text.", session: operator })).toMatchObject({ duplicate: false, document: { id: "doc-2" } });
  });

  it("says to choose a customer instead of failing when all customers are selected", async () => {
    const everywhere: SessionPayload = { ...operator, roles: ["admin"], currentTeamId: null };
    await expect(createKnowledgeBase({ name: "Runbooks", session: everywhere })).rejects.toThrow(apiZh["apiAiChat.knowledgeCustomerRequired"]!);
    expect(db.$transaction).not.toHaveBeenCalled();
    // The chosen customer is used (and checked to be live inside the transaction).
    const tx = { $queryRaw: vi.fn(async () => [{ id: "team-9" }]), knowledgeBase: { create: vi.fn(async ({ data }: { data: Row }) => ({ id: "kb-9", ...data })) } };
    db.$transaction.mockImplementation(async (run: (client: typeof tx) => unknown) => run(tx));
    expect(await createKnowledgeBase({ name: "Runbooks", session: everywhere, teamId: "team-9" })).toMatchObject({ id: "kb-9", teamId: "team-9" });
    // Only an account that works across customers may name one; with a customer selected it must be that one.
    await expect(createKnowledgeBase({ name: "x", session: { ...operator, currentTeamId: null }, teamId: "team-9" })).rejects.toThrow(apiZh["apiAiChat.knowledgeCustomerRequired"]!);
    await expect(createKnowledgeBase({ name: "x", session: operator, teamId: "team-9" })).rejects.toThrow(apiZh["apiAiChat.knowledgeCustomerMismatch"]!);
  });

  it("renames, describes and disables a base inside the viewer's scope", async () => {
    db.knowledgeBase.updateMany.mockResolvedValue({ count: 1 });
    db.knowledgeBase.findFirst.mockResolvedValue({ id: "kb-1", name: "Ops", description: null, isActive: false, updatedAt: now });
    expect(await updateKnowledgeBase("kb-1", { name: " Ops ", description: "", isActive: false }, operator)).toMatchObject({ name: "Ops", isActive: false });
    expect(db.knowledgeBase.updateMany).toHaveBeenCalledWith({
      where: { id: "kb-1", team: { deletedAt: null }, teamId: "team-1" },
      data: { name: "Ops", description: null, isActive: false },
    });
    db.knowledgeBase.updateMany.mockResolvedValue({ count: 0 });
    await expect(updateKnowledgeBase("kb-other", { isActive: true }, operator)).rejects.toMatchObject({ status: 404 });
    await expect(updateKnowledgeBase("kb-1", { name: "  " }, operator)).rejects.toMatchObject({ status: 400 });
  });

  it("accepts text files for upload and nothing else", () => {
    for (const name of ["runbook.md", "NOTES.TXT", "values.yaml", "compose.yml", "alerts.json", "guide.markdown"]) expect(isKnowledgeUploadName(name), name).toBe(true);
    for (const name of ["report.pdf", "photo.png", "archive.tar.gz", "script", "book.docx"]) expect(isKnowledgeUploadName(name), name).toBe(false);
  });
});

/* ── S1-P2-10 ───────────────────────────────────────────────────────── */

describe("S1-P2-10 a new conversation starts with the server tools on for an account that may use them", () => {
  const create = async (session: SessionPayload, input: Row = {}) => {
    db.aiProvider.findFirst.mockResolvedValue({ id: "prov-1" });
    db.aiConversation.create.mockImplementation(async ({ data }: { data: Row }) => ({ id: "conv-9", pinnedServerIds: [], automationModeExpiresAt: null, ...data }));
    await createConversation({ providerId: "prov-1", model: "gpt-test", ...input }, session);
    return db.aiConversation.create.mock.lastCall![0].data as Row;
  };

  it("turns them on in Confirm mode with server:ssh, and leaves them off without", async () => {
    expect(await create(operator)).toMatchObject({ hostingEnabled: true, automationMode: "ASSISTED" });
    expect(await create({ ...operator, permissions: ["ai:chat"] })).toMatchObject({ hostingEnabled: false, automationMode: "ASSISTED" });
  });

  it("keeps an explicit choice", async () => {
    expect(await create(operator, { hostingEnabled: false })).toMatchObject({ hostingEnabled: false });
    expect(await create({ ...operator, permissions: ["ai:chat"] }, { hostingEnabled: true })).toMatchObject({ hostingEnabled: true });
  });

  it("asks for them from the page for an account with server:ssh", () => {
    const hook = readFileSync(path.resolve(process.cwd(), "src/app/ai/hooks/use-ai-send-actions.ts"), "utf8");
    // Manual (ASSISTED) unless the quick start chose Auto.
    expect(hook).toMatch(/const automationMode = options\?\.automationMode \?\? "ASSISTED";/);
    expect(hook).toMatch(/serverToolsByDefault\s*\? \{ hostingEnabled: true, automationMode \}/);
    expect(readFileSync(path.resolve(process.cwd(), "src/app/ai/page.tsx"), "utf8")).toMatch(/canUseServerTools: sessionHasPermission\(session, "server:ssh"\)/);
  });
});
