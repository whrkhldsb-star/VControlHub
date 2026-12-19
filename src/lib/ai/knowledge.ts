/**
 * Knowledge Base / RAG — chunking + lexical retrieval.
 *
 * Design (pragmatic, production-safe):
 * - Documents are chunked into overlapping windows (~800 chars / ~120 overlap)
 * - Retrieval ranks chunks by keyword coverage + phrase boost (no external vector DB)
 * - Results are injected into AI chat as grounded context and exposed as a hosted tool
 * - Team scope applied when session has currentTeamId
 */

import { apiCopy } from "@/lib/i18n/api-copy";
import type { SessionPayload } from "@/lib/auth/session";
import { seesAllCustomers, teamCreateData, teamWhere } from "@/lib/auth/team-scope";
import { prisma } from "@/lib/db";
import { BusinessError, NotFoundError, ValidationError } from "@/lib/errors";
import { t } from "@/lib/i18n/service-translations";
import { hashKnowledgeContent, chunkKnowledgeText } from "./knowledge-text";

export {
  hashKnowledgeContent,
  estimateTokens,
  chunkKnowledgeText,
  tokenizeQuery,
  type KnowledgeRelevance,
  SEARCH_RELEVANCE,
  AUTOMATIC_RELEVANCE,
  isRelevantKnowledgeMatch,
  scoreChunkAgainstQuery,
} from "./knowledge-text";
export {
  type KnowledgeHit,
  type KnowledgeBudget,
  searchKnowledge,
  formatKnowledgeContext,
  buildKnowledgeContextForPrompt,
} from "./knowledge-search";

const MAX_DOCUMENT_CHARS = 200_000;

/**
 * Every active knowledge base in scope. It used to stop at the 100 most
 * recently updated, and the page has no other way to reach an older one:
 * it could not be opened, filled or deleted any more. Read in pages.
 */
export async function listKnowledgeBases(
  session?: Pick<SessionPayload, "userId" | "roles" | "currentTeamId">,
) {
  const PAGE = 100;
  // Disabled bases are listed too (the page marks them and offers to enable them again): filtered out, a base
  // that was switched off could never be switched back on. Retrieval and ingestion still require an active one.
  const where = { team: { deletedAt: null }, ...(session ? teamWhere(session) : {}) };
  const bases = [];
  let cursor: { id: string } | undefined;
  do {
    const page = await prisma.knowledgeBase.findMany({
      where,
      orderBy: [{ updatedAt: "desc" }, { id: "desc" }],
      take: PAGE,
      ...(cursor ? { cursor, skip: 1 } : {}),
      include: {
        _count: { select: { documents: true, chunks: true } },
        team: { select: { id: true, name: true } },
        creator: { select: { username: true, displayName: true } },
      },
    });
    bases.push(...page);
    cursor = page.length === PAGE ? { id: page[page.length - 1]!.id } : undefined;
  } while (cursor);
  return bases;
}

export async function createKnowledgeBase(input: {
  name: string;
  description?: string;
  session?: Pick<SessionPayload, "userId" | "roles" | "currentTeamId">;
  /** The customer the base belongs to, chosen by an account that works across all customers (none selected). */
  teamId?: string;
}) {
  const name = input.name.trim();
  if (!name) throw new ValidationError(t("backend.ai.knowledgeBaseNameIsRequired"));
  if (name.length > 120) throw new ValidationError(t("backend.ai.nameIsTooLong"));
  // A knowledge base belongs to one customer. With "all customers" selected there is none to put it in: that used
  // to fail with a bare permission error. The customer is now named in the request (only by an account that sees
  // every customer), or the answer says to choose one.
  const session = input.session ?? { currentTeamId: null };
  const chosen = input.teamId?.trim();
  let teamId: string | undefined;
  if (session.currentTeamId) {
    if (chosen && chosen !== session.currentTeamId) throw new ValidationError(t("apiAiChat.knowledgeCustomerMismatch"));
    teamId = teamCreateData(session).teamId;
  } else if (chosen && input.session && seesAllCustomers(input.session)) {
    teamId = chosen;
  } else {
    throw new ValidationError(t("apiAiChat.knowledgeCustomerRequired"));
  }
  return prisma.$transaction(async (tx) => {
    const live = await tx.$queryRaw<Array<{ id: string }>>`SELECT id FROM teams WHERE id = ${teamId} AND "deletedAt" IS NULL FOR SHARE`;
    if (!live.length) throw new NotFoundError(t("backend.customer.notFound"));
    return tx.knowledgeBase.create({ data: { name, description: input.description?.trim() || null, createdBy: input.session?.userId ?? null, teamId } });
  });
}

/** Documents per page of a knowledge base's list. */
export const KNOWLEDGE_DOCUMENT_PAGE_SIZE = 100;

export async function getKnowledgeBase(
  id: string,
  session?: Pick<SessionPayload, "userId" | "roles" | "currentTeamId">,
  /** Documents to skip: later pages of the list (every document stays reachable). */
  documentOffset = 0,
) {
  return prisma.knowledgeBase.findFirst({
    where: {
      id,
      team: { deletedAt: null }, ...(session ? teamWhere(session) : {}),
    },
    include: {
      documents: {
        orderBy: [{ updatedAt: "desc" }, { id: "desc" }],
        skip: Math.max(0, Math.floor(documentOffset)),
        take: KNOWLEDGE_DOCUMENT_PAGE_SIZE,
        select: {
          id: true,
          title: true,
          sourceType: true,
          status: true,
          chunkCount: true,
          contentHash: true,
          createdAt: true,
          updatedAt: true,
          errorMessage: true,
        },
      },
      _count: { select: { documents: true, chunks: true } },
    },
  });
}

export async function deleteKnowledgeBase(
  id: string,
  session?: Pick<SessionPayload, "userId" | "roles" | "currentTeamId">,
) {
  const existing = await getKnowledgeBase(id, session);
  if (!existing) throw new NotFoundError(t("backend.ai.knowledgeBaseNotFound"));
  const deleted = await prisma.knowledgeBase.deleteMany({
    where: { id, team: { deletedAt: null }, ...(session ? teamWhere(session) : {}) },
  });
  if (deleted.count === 0) throw new NotFoundError(t("backend.ai.knowledgeBaseNotFound"));
  return { id };
}

export async function ingestKnowledgeDocument(input: {
  knowledgeBaseId: string;
  title: string;
  content: string;
  sourceType?: "TEXT" | "MARKDOWN" | "NOTE";
  session?: Pick<SessionPayload, "userId" | "roles" | "currentTeamId">;
}) {
  const kb = await getKnowledgeBase(input.knowledgeBaseId, input.session);
  if (!kb) throw new NotFoundError(t("backend.ai.knowledgeBaseNotFound"));
  if (!kb.isActive) throw new BusinessError(t("backend.ai.knowledgeBaseIsInactive"));

  const title = input.title.trim();
  const content = input.content.replace(/\0/g, "");
  if (!title) throw new ValidationError(t("backend.ai.documentTitleIsRequired"));
  if (!content.trim()) throw new ValidationError(t("backend.ai.documentContentIsRequired"));
  if (content.length > MAX_DOCUMENT_CHARS) {
    throw new ValidationError(apiCopy("apiCopy.document.exceeds.characters.32f5385e", { v0: String(MAX_DOCUMENT_CHARS) }));
  }

  const chunks = chunkKnowledgeText(content);
  const contentHash = hashKnowledgeContent(content);
  return prisma.$transaction(async (tx) => {
    const live = await tx.$queryRaw<Array<{ id: string }>>`SELECT b.id FROM knowledge_bases b
      JOIN teams owner ON owner.id = b."teamId" WHERE b.id = ${kb.id} AND b."teamId" = ${kb.teamId}
        AND b."isActive" AND owner."deletedAt" IS NULL FOR SHARE OF b, owner`;
    if (!live.length) throw new NotFoundError(t("backend.ai.knowledgeBaseNotFound"));
    // The same text is stored once per base (the hash was recorded and never read): a second copy doubled every
    // one of its excerpts in retrieval. The existing document is answered instead.
    const duplicate = typeof tx.knowledgeDocument.findFirst === "function"
      ? await tx.knowledgeDocument.findFirst({ where: { knowledgeBaseId: kb.id, contentHash }, orderBy: { createdAt: "asc" } })
      : null;
    if (duplicate) return { document: duplicate, chunkCount: duplicate.chunkCount, duplicate: true as const };
    const document = await tx.knowledgeDocument.create({
      data: {
        knowledgeBaseId: kb.id,
        title: title.slice(0, 200),
        sourceType: input.sourceType ?? "TEXT",
        content,
        contentHash,
        status: "READY",
        chunkCount: chunks.length,
        createdBy: input.session?.userId ?? null,
      },
    });
    await tx.knowledgeChunk.createMany({
      data: chunks.map((chunk) => ({ ...chunk, knowledgeBaseId: kb.id, documentId: document.id })),
    });
    return { document, chunkCount: chunks.length, duplicate: false as const };
  });
}

type KnowledgeSession = Pick<SessionPayload, "userId" | "roles" | "currentTeamId">;

/** Rename, describe, disable or enable a knowledge base (a disabled base keeps its documents and answers nothing). */
export async function updateKnowledgeBase(
  id: string,
  input: { name?: string; description?: string | null; isActive?: boolean },
  session?: KnowledgeSession,
) {
  const data: { name?: string; description?: string | null; isActive?: boolean } = {};
  if (input.name !== undefined) {
    const name = input.name.trim();
    if (!name) throw new ValidationError(t("backend.ai.knowledgeBaseNameIsRequired"));
    if (name.length > 120) throw new ValidationError(t("backend.ai.nameIsTooLong"));
    data.name = name;
  }
  if (input.description !== undefined) data.description = input.description?.trim() || null;
  if (input.isActive !== undefined) data.isActive = input.isActive;
  const where = { id, team: { deletedAt: null }, ...(session ? teamWhere(session) : {}) };
  if (Object.keys(data).length > 0) {
    const updated = await prisma.knowledgeBase.updateMany({ where, data });
    if (!updated.count) throw new NotFoundError(t("backend.ai.knowledgeBaseNotFound"));
  }
  const base = await prisma.knowledgeBase.findFirst({ where, select: { id: true, name: true, description: true, isActive: true, updatedAt: true } });
  if (!base) throw new NotFoundError(t("backend.ai.knowledgeBaseNotFound"));
  return base;
}

/** One document with its content, for viewing and editing (the list carries no content). */
export async function getKnowledgeDocument(documentId: string, session?: KnowledgeSession) {
  const document = await prisma.knowledgeDocument.findFirst({
    where: { id: documentId, knowledgeBase: { team: { deletedAt: null }, ...(session ? teamWhere(session) : {}) } },
    select: {
      id: true, knowledgeBaseId: true, title: true, sourceType: true, content: true, contentHash: true, status: true,
      chunkCount: true, createdAt: true, updatedAt: true,
    },
  });
  if (!document) throw new NotFoundError(t("backend.ai.documentNotFound"));
  return document;
}

/**
 * Change a document's title and/or content in place. New content is re-chunked in the same transaction, so
 * retrieval never sees half of the old text and half of the new; content another document of the base already
 * holds is refused (it would be a duplicate).
 */
export async function updateKnowledgeDocument(
  documentId: string,
  input: { title?: string; content?: string },
  session?: KnowledgeSession,
) {
  const existing = await getKnowledgeDocument(documentId, session);
  const data: { title?: string; content?: string; contentHash?: string; chunkCount?: number; status?: string; errorMessage?: null } = {};
  if (input.title !== undefined) {
    const title = input.title.trim();
    if (!title) throw new ValidationError(t("backend.ai.documentTitleIsRequired"));
    data.title = title.slice(0, 200);
  }
  let chunks: ReturnType<typeof chunkKnowledgeText> | null = null;
  if (input.content !== undefined) {
    const content = input.content.replace(/\0/g, "");
    if (!content.trim()) throw new ValidationError(t("backend.ai.documentContentIsRequired"));
    if (content.length > MAX_DOCUMENT_CHARS) {
      throw new ValidationError(apiCopy("apiCopy.document.exceeds.characters.32f5385e", { v0: String(MAX_DOCUMENT_CHARS) }));
    }
    const contentHash = hashKnowledgeContent(content);
    if (contentHash !== existing.contentHash) {
      chunks = chunkKnowledgeText(content);
      Object.assign(data, { content, contentHash, chunkCount: chunks.length, status: "READY", errorMessage: null });
    }
  }
  if (Object.keys(data).length === 0) return { document: existing, chunkCount: existing.chunkCount, changed: false };
  return prisma.$transaction(async (tx) => {
    const live = await tx.$queryRaw<Array<{ id: string }>>`SELECT b.id FROM knowledge_bases b
      JOIN teams owner ON owner.id = b."teamId" WHERE b.id = ${existing.knowledgeBaseId}
        AND owner."deletedAt" IS NULL FOR SHARE OF b, owner`;
    if (!live.length) throw new NotFoundError(t("backend.ai.knowledgeBaseNotFound"));
    if (data.contentHash) {
      const duplicate = await tx.knowledgeDocument.findFirst({
        where: { knowledgeBaseId: existing.knowledgeBaseId, contentHash: data.contentHash, id: { not: documentId } },
        select: { id: true, title: true },
      });
      if (duplicate) throw new ValidationError(t("apiAiChat.knowledgeDuplicateDocument", { title: duplicate.title }));
    }
    const updated = await tx.knowledgeDocument.updateMany({
      where: { id: documentId, knowledgeBaseId: existing.knowledgeBaseId, contentHash: existing.contentHash },
      data,
    });
    // Edited meanwhile by someone else: nothing is overwritten.
    if (!updated.count) throw new BusinessError(t("apiAiChat.knowledgeDocumentChanged"));
    if (chunks) {
      await tx.knowledgeChunk.deleteMany({ where: { documentId } });
      await tx.knowledgeChunk.createMany({
        data: chunks.map((chunk) => ({ ...chunk, knowledgeBaseId: existing.knowledgeBaseId, documentId })),
      });
    }
    return { document: { ...existing, ...data }, chunkCount: chunks ? chunks.length : existing.chunkCount, changed: true };
  });
}

/** Finish uploads left between the two commits used by older versions. */
export async function recoverPendingKnowledgeDocuments() {
  let cursor: string | undefined;
  for (;;) {
    const documents: Array<{ id: string; knowledgeBaseId: string; content: string }> = await prisma.knowledgeDocument.findMany({
      where: { status: "PENDING", knowledgeBase: { team: { deletedAt: null } }, ...(cursor && { id: { gt: cursor } }) },
      select: { id: true, knowledgeBaseId: true, content: true }, orderBy: { id: "asc" }, take: 25,
    });
    for (const doc of documents) {
      const chunks = chunkKnowledgeText(doc.content);
      await prisma.$transaction(async (tx) => {
        await tx.$queryRaw`SELECT id FROM knowledge_bases WHERE id = ${doc.knowledgeBaseId} FOR SHARE`;
        const claimed = await tx.knowledgeDocument.updateMany({
          where: { id: doc.id, status: "PENDING", knowledgeBase: { team: { deletedAt: null } } },
          data: { status: "READY", chunkCount: chunks.length, errorMessage: null },
        });
        if (!claimed.count) return;
        await tx.knowledgeChunk.deleteMany({ where: { documentId: doc.id } });
        await tx.knowledgeChunk.createMany({ data: chunks.map((chunk) => ({ ...chunk, knowledgeBaseId: doc.knowledgeBaseId, documentId: doc.id })) });
      });
    }
    if (documents.length < 25) return;
    cursor = documents[documents.length - 1]!.id;
  }
}

export async function deleteKnowledgeDocument(
  documentId: string,
  session?: Pick<SessionPayload, "userId" | "roles" | "currentTeamId">,
) {
  const deleted = await prisma.knowledgeDocument.deleteMany({
    where: { id: documentId, knowledgeBase: { team: { deletedAt: null }, ...(session ? teamWhere(session) : {}) } },
  });
  if (!deleted.count) throw new NotFoundError(t("backend.ai.documentNotFound"));
  return { id: documentId };
}
