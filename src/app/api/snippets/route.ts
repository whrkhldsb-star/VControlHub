import { NextResponse } from "next/server";

import { withApiRoute } from "@/lib/auth/api-guard";
import { sessionHasPermission } from "@/lib/auth/authorization";
import type { SessionPayload } from "@/lib/auth/session";
import { GENERAL_READ_LIMIT, GENERAL_WRITE_LIMIT } from "@/lib/http/rate-limit-presets";
import { canMutateSnippet } from "@/lib/snippet/permissions";
import { createSnippet, deleteSnippet, getSnippet, listSnippets, snippetViewer, updateSnippet } from "@/lib/snippet/service";
import {
  createSnippetSchema,
  deleteSnippetQuerySchema,
  listSnippetsQuerySchema,
  updateSnippetSchema,
} from "@/lib/snippet/schema";
import { z } from "zod";
import { auditUserAction } from "@/lib/audit/service";

export const dynamic = "force-dynamic";

const snippetsGetQuerySchema = listSnippetsQuerySchema.extend({
  id: z.string().trim().min(1).optional(),
});

/**
 * Actor handed to the snippet service. `canManageAll` is gated on the far
 * narrower `role:manage`, never on this route's `snippet:manage` — that flag
 * is the override that lets someone edit/delete other people's snippets.
 */
function snippetActor(session: SessionPayload) {
  return {
    ...snippetViewer(session),
    // The same rule as snippetCanManageAll (lib/snippet/permissions), which the page applies to its rows.
    canManageAll: sessionHasPermission(session, "role:manage"),
  };
}

export async function GET(request: Request) {
  return withApiRoute(
    request,
    { permission: "snippet:manage", rateLimit: GENERAL_READ_LIMIT, querySchema: snippetsGetQuerySchema },
    async ({ session, query }) => {
      const actor = snippetActor(session);
      // Each row says whether this reader may change it: shared snippets of other authors are read-only to them.
      if (query.id) {
        const snippet = await getSnippet(query.id, actor);
        return NextResponse.json({ snippet: { ...snippet, canEdit: canMutateSnippet(snippet.createdBy, actor) } });
      }
      const snippets = await listSnippets({
        viewer: snippetViewer(session),
        q: query.q,
        language: query.language,
        osDialect: query.osDialect,
        targetOs: query.targetOs,
        showAllOs: query.showAllOs,
      });
      return NextResponse.json({
        snippets: snippets.map((row) => ({ ...row, canEdit: canMutateSnippet(row.createdBy, actor) })),
      });
    },
  );
}

export async function POST(request: Request) {
  return withApiRoute(
    request,
    {
      permission: "snippet:manage",
      rateLimit: GENERAL_WRITE_LIMIT,
      bodySchema: createSnippetSchema,
    },
    async ({ session, body }) => {
      const snippet = await createSnippet({ ...body, createdBy: session.userId }, snippetViewer(session));
      await auditUserAction(session.userId, "snippet.create", { snippetId: snippet.id }, undefined, session.currentTeamId);
      return NextResponse.json(
        { snippet: { ...snippet, canEdit: true } },
        { status: 201 },
      );
    },
  );
}

export async function PATCH(request: Request) {
  return withApiRoute(
    request,
    {
      permission: "snippet:manage",
      rateLimit: GENERAL_WRITE_LIMIT,
      bodySchema: updateSnippetSchema,
    },
    async ({ session, body }) => {
      const { id, ...data } = body;
      // AppErrors (Forbidden/NotFound/Validation) bubble to withApiRoute's
      // apiCatch, which maps each type to its status — do not string-match
      // English messages (messages are not stable error codes).
      const snippet = await updateSnippet(id, data, snippetActor(session));
      await auditUserAction(session.userId, "snippet.update", { snippetId: id }, undefined, session.currentTeamId);
      return NextResponse.json({ snippet: { ...snippet, canEdit: true } });
    },
  );
}

export async function DELETE(request: Request) {
  return withApiRoute(
    request,
    {
      permission: "snippet:manage",
      rateLimit: GENERAL_WRITE_LIMIT,
      querySchema: deleteSnippetQuerySchema,
    },
    async ({ session, query }) => {
      await deleteSnippet(query.id, snippetActor(session));
      await auditUserAction(session.userId, "snippet.delete", { snippetId: query.id }, undefined, session.currentTeamId);
      return NextResponse.json({ success: true });
    },
  );
}
