// @vitest-environment node
import { randomUUID } from "node:crypto";
import { afterAll, beforeAll, describe, expect, it } from "vitest";
import { prisma } from "@/lib/db";
import { assertDisposableTestDatabase } from "@/test/assert-test-db";
import { applyMigrationSql } from "@/test/helpers/migration-sql";
import { deleteKnowledgeDocument, ingestKnowledgeDocument, searchKnowledge } from "../knowledge";
import { hashKnowledgeContent } from "../knowledge-text";

const MIGRATION = "20261222010600_knowledge_documents_left_pending";

/**
 * Releases before 2026-11-21 stored an upload PENDING first and its index in a second commit. One cut off between
 * them is marked FAILED once, so nothing indexes it at start any more; once deleted, the same text uploads again.
 */
describe.skipIf(process.env.RUN_DATABASE_INTEGRATION_TESTS !== "1")("knowledge documents left PENDING by an interrupted upload (PostgreSQL)", () => {
  const teamId = "w5a-kb-" + randomUUID();
  const knowledgeBaseId = teamId;
  const session = { userId: teamId, roles: ["operator"] as never, currentTeamId: teamId };
  const migrate = () => applyMigrationSql(MIGRATION, { knowledge_documents: `"knowledgeBaseId" = '${knowledgeBaseId}'` });

  beforeAll(async () => {
    assertDisposableTestDatabase();
    await prisma.team.create({ data: { id: teamId, slug: teamId, name: teamId } });
    await prisma.user.create({ data: { id: teamId, username: teamId, passwordHash: "fixture" } });
    await prisma.knowledgeBase.create({ data: { id: knowledgeBaseId, name: teamId, teamId } });
  });
  afterAll(async () => {
    await prisma.knowledgeBase.deleteMany({ where: { id: knowledgeBaseId } });
    await prisma.team.deleteMany({ where: { id: teamId } });
    await prisma.user.deleteMany({ where: { id: teamId } });
    await prisma.$disconnect();
  });

  it("marks them failed for the page to ask for a new upload, and the same text then indexes", async () => {
    const content = "legacy handover runbook";
    const { document: ready } = await ingestKnowledgeDocument({ knowledgeBaseId, title: "ready", content: "current failover runbook", session });
    const pending = await prisma.knowledgeDocument.create({ data: {
      knowledgeBaseId, title: "interrupted", content, contentHash: hashKnowledgeContent(content), status: "PENDING",
    } });

    await migrate();

    expect(await prisma.knowledgeDocument.findUniqueOrThrow({ where: { id: pending.id } }))
      .toMatchObject({ status: "FAILED", errorMessage: expect.any(String), chunkCount: 0 });
    expect(await prisma.knowledgeDocument.findUniqueOrThrow({ where: { id: ready.id } })).toMatchObject({ status: "READY", errorMessage: null });
    expect(await searchKnowledge({ session, knowledgeBaseId, query: "handover" })).toEqual([]);
    // The same text is stored once per base: the failed copy answers a new upload until it is deleted.
    expect(await ingestKnowledgeDocument({ knowledgeBaseId, title: "again", content, session })).toMatchObject({ duplicate: true, document: { id: pending.id } });
    await deleteKnowledgeDocument(pending.id, session);
    const { document, duplicate } = await ingestKnowledgeDocument({ knowledgeBaseId, title: "again", content, session });
    expect({ status: document.status, duplicate }).toEqual({ status: "READY", duplicate: false });
    expect(await searchKnowledge({ session, knowledgeBaseId, query: "handover" })).toMatchObject([{ documentId: document.id }]);

    const before = await prisma.knowledgeDocument.findMany({ where: { knowledgeBaseId }, orderBy: { id: "asc" } });
    await migrate();
    expect(await prisma.knowledgeDocument.findMany({ where: { knowledgeBaseId }, orderBy: { id: "asc" } })).toEqual(before);
  });
});
