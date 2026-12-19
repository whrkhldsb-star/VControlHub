import { apiCopy } from "@/lib/i18n/api-copy";
/**
 * GET    /api/knowledge                 — list knowledge bases
 * POST   /api/knowledge                 — create base | update base | ingest doc | read doc | update doc | search
 * DELETE /api/knowledge?id=             — delete base
 * DELETE /api/knowledge?documentId=     — delete document
 */
import { z } from "zod";

import {
  createKnowledgeBase,
  deleteKnowledgeBase,
  deleteKnowledgeDocument,
  getKnowledgeDocument,
  ingestKnowledgeDocument,
  listKnowledgeBases,
  searchKnowledge,
  updateKnowledgeBase,
  updateKnowledgeDocument,
} from "@/lib/ai/knowledge";
import { auditUserAction } from "@/lib/auth/audit-log";
import { sessionHasPermission } from "@/lib/auth/authorization";
import { withApiRoute } from "@/lib/auth/api-guard";
import { parseSearchParams } from "@/lib/http/parse-search-params";
import { GENERAL_READ_LIMIT, GENERAL_WRITE_LIMIT } from "@/lib/http/rate-limit-presets";
import { ValidationError } from "@/lib/errors";
import { jsonResponse } from "@/lib/http/json-response";

const postSchema = z.discriminatedUnion("action", [
  z.object({
    action: z.literal("create_base"),
    name: z.string().trim().min(1).max(120),
    description: z.string().trim().max(500).optional(),
    // The customer the base belongs to, for an account working across all customers.
    teamId: z.string().trim().min(1).max(64).optional(),
  }),
  z.object({
    action: z.literal("update_base"),
    knowledgeBaseId: z.string().trim().min(1),
    name: z.string().trim().min(1).max(120).optional(),
    description: z.string().trim().max(500).nullable().optional(),
    isActive: z.boolean().optional(),
  }),
  z.object({
    action: z.literal("get_document"),
    documentId: z.string().trim().min(1),
  }),
  z.object({
    action: z.literal("update_document"),
    documentId: z.string().trim().min(1),
    title: z.string().trim().min(1).max(200).optional(),
    content: z.string().min(1).max(200_000).optional(),
  }),
  z.object({
    action: z.literal("ingest"),
    knowledgeBaseId: z.string().trim().min(1),
    title: z.string().trim().min(1).max(200),
    content: z.string().min(1).max(200_000),
    sourceType: z.enum(["TEXT", "MARKDOWN", "NOTE"]).optional(),
  }),
  z.object({
    action: z.literal("search"),
    query: z.string().trim().min(1).max(500),
    knowledgeBaseId: z.string().trim().min(1).optional(),
    limit: z.number().int().min(1).max(8).optional(),
  }),
]);

export async function GET(request: Request) {
  return withApiRoute(
    request,
    {
      permission: "ai:chat",
      rateLimit: GENERAL_READ_LIMIT,
      errorMessage: apiCopy("apiCopy.failed.to.list.knowledge.bases.fcb21705"),
    },
    async ({ session }) => {
      const bases = await listKnowledgeBases(session);
      return jsonResponse({
        knowledgeBases: bases.map((b) => ({
          id: b.id,
          name: b.name,
          ...(!session.currentTeamId && b.team ? { team: b.team } : {}),
          description: b.description,
          isActive: b.isActive,
          documentCount: b._count.documents,
          chunkCount: b._count.chunks,
          updatedAt: b.updatedAt,
          creator: b.creator,
        })),
      });
    },
  );
}

export async function POST(request: Request) {
  return withApiRoute(
    request,
    {
      // create_base/ingest require ai:manage; search stays ai:chat.
      permission: "ai:chat",
      optionalTokenPermissions: ["ai:manage"],
      rateLimit: GENERAL_WRITE_LIMIT,
      bodySchema: postSchema,
      errorMessage: apiCopy("apiCopy.knowledge.action.failed.b714a38d"),
    },
    async ({ session, body }) => {
      // Every write requires ai:manage; searching and reading a document only need ai:chat.
      if (body.action === "create_base" || body.action === "ingest" || body.action === "update_base" || body.action === "update_document") {
        if (!sessionHasPermission(session, "ai:manage")) {
          return jsonResponse(
            { error: apiCopy("apiCopy.insufficient.permissions.to.manage.knowledge.base.c0a425b3") },
            { status: 403 },
          );
        }
      }
      if (body.action === "create_base") {
        const base = await createKnowledgeBase({
          name: body.name,
          description: body.description,
          session: session,
          teamId: body.teamId,
        });
        await auditUserAction(session.userId, "knowledge.base.create", {
          knowledgeBaseId: base.id,
          name: base.name,
        }, undefined, base.teamId ?? session.currentTeamId);
        return jsonResponse({ knowledgeBase: base }, { status: 201 });
      }

      if (body.action === "update_base") {
        const base = await updateKnowledgeBase(body.knowledgeBaseId, {
          name: body.name,
          description: body.description,
          isActive: body.isActive,
        }, session);
        await auditUserAction(session.userId, "knowledge.base.update", {
          knowledgeBaseId: base.id,
          name: base.name,
          isActive: base.isActive,
        }, undefined, session.currentTeamId);
        return jsonResponse({ knowledgeBase: base });
      }

      if (body.action === "get_document") {
        const document = await getKnowledgeDocument(body.documentId, session);
        return jsonResponse({ document });
      }

      if (body.action === "update_document") {
        const result = await updateKnowledgeDocument(body.documentId, { title: body.title, content: body.content }, session);
        if (result.changed) {
          await auditUserAction(session.userId, "knowledge.document.update", {
            knowledgeBaseId: result.document.knowledgeBaseId,
            documentId: result.document.id,
            chunkCount: result.chunkCount,
          }, undefined, session.currentTeamId);
        }
        // The content is not echoed back: the editor has it.
        const { content: _content, ...document } = result.document;
        return jsonResponse({ document, chunkCount: result.chunkCount, changed: result.changed });
      }

      if (body.action === "ingest") {
        const result = await ingestKnowledgeDocument({
          knowledgeBaseId: body.knowledgeBaseId,
          title: body.title,
          content: body.content,
          sourceType: body.sourceType,
          session: session,
        });
        // The same text already in this base: nothing was written, and the answer says which document holds it.
        if (result.duplicate) {
          return jsonResponse({ document: result.document, chunkCount: result.chunkCount, duplicate: true });
        }
        await auditUserAction(session.userId, "knowledge.document.ingest", {
          knowledgeBaseId: body.knowledgeBaseId,
          documentId: result.document.id,
          chunkCount: result.chunkCount,
        }, undefined, session.currentTeamId);
        return jsonResponse(
          {
            document: result.document,
            chunkCount: result.chunkCount,
          },
          { status: 201 },
        );
      }

      // search
      const hits = await searchKnowledge({
        query: body.query,
        knowledgeBaseId: body.knowledgeBaseId,
        limit: body.limit,
        session: session,
      });
      return jsonResponse({ hits, count: hits.length });
    },
  );
}

export async function DELETE(request: Request) {
  return withApiRoute(
    request,
    {
      permission: "ai:manage",
      rateLimit: GENERAL_WRITE_LIMIT,
      errorMessage: apiCopy("apiCopy.knowledge.delete.failed.313df9c8"),
    },
    async ({ session }) => {
      const { id, documentId } = parseSearchParams(
        request,
        z.object({
          id: z.string().trim().min(1).optional(),
          documentId: z.string().trim().min(1).optional(),
        }),
      );
      if (documentId) {
        const result = await deleteKnowledgeDocument(documentId, session);
        await auditUserAction(session.userId, "knowledge.document.delete", {
          documentId: result.id,
        }, undefined, session.currentTeamId);
        return jsonResponse({ success: true, documentId: result.id });
      }
      if (!id) throw new ValidationError(apiCopy("apiCopy.id.or.documentid.is.required.f3d0d22b"));
      const result = await deleteKnowledgeBase(id, session);
      await auditUserAction(session.userId, "knowledge.base.delete", {
        knowledgeBaseId: result.id,
      }, undefined, session.currentTeamId);
      return jsonResponse({ success: true, id: result.id });
    },
  );
}
