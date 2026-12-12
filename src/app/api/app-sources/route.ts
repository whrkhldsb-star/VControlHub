import { apiCopy } from "@/lib/i18n/api-copy";
import { NextResponse } from "next/server";
import { z } from "zod";

import { withApiRoute } from "@/lib/auth/api-guard";
import { GENERAL_READ_LIMIT, GENERAL_WRITE_LIMIT } from "@/lib/http/rate-limit-presets";
import { parseSearchParams } from "@/lib/http/parse-search-params";
import { createAppSource, deleteAppSource, listAppSources, setAppSourceEnabled, syncAppSources } from "@/lib/quick-service/app-sources";
import { auditUserAction } from "@/lib/audit/service";
export const dynamic = "force-dynamic";

/* ── GET /api/app-sources — list sources + remote apps ────────── */

export async function GET(request: Request) {
  return withApiRoute(
    request,
    { permission: "user:manage", rateLimit: GENERAL_READ_LIMIT, errorMessage: apiCopy("apiCopy.server.error.dfe0c2e8") },
    async () => {
      const { includeApps = true, cursor } = parseSearchParams(
        request,
        z.object({
          cursor: z.string().max(128).optional(),
          includeApps: z
            .string()
            .optional()
            .transform((value) => value !== "false"),
        }),
      );

      return NextResponse.json(await listAppSources(includeApps, cursor));
    },
  );
}

/* ── POST /api/app-sources — add a new source ─────────────────── */

const addSourceSchema = z.object({
  name: z
    .string()
    .min(1)
    .max(64)
    .regex(/^[a-z0-9-]+$/),
  displayName: z.string().min(1).max(128),
  url: z.string().url(),
  type: z.enum(["json", "github", "linuxserver"]).default("json"),
});

export async function POST(request: Request) {
  return withApiRoute(
    request,
    {
      permission: "user:manage",
      rateLimit: GENERAL_WRITE_LIMIT,
      bodySchema: addSourceSchema,
      // No onError: the guard expects it to return a Response, and this one threw, so every failure (a name that
      // exists, a private URL, a bad body) escaped as an unhandled 500 with no message. apiCatch maps an AppError
      // to its own status.
      errorMessage: apiCopy("apiCopy.operation.failed.4e1af7c7"),
    },
    async ({ body, session }) => {
      const source = await createAppSource(body);
      await auditUserAction(session.userId, "app-source.create", { sourceId: source.id }, undefined, null);
      return NextResponse.json({ source }, { status: 201 });
    },
  );
}

/* ── PATCH /api/app-sources — sync sources ─────────────────────── */

const syncSchema = z.object({
  action: z.literal("sync"),
  sourceId: z.string().optional(),
});

const toggleSchema = z.object({
  action: z.literal("toggle"),
  sourceId: z.string(),
  enabled: z.boolean(),
});

const updateSchema = z.discriminatedUnion("action", [syncSchema, toggleSchema]);

export async function PATCH(request: Request) {
  return withApiRoute(
    request,
    {
      permission: "user:manage",
      rateLimit: GENERAL_WRITE_LIMIT,
      errorMessage: apiCopy("apiCopy.operation.failed.4e1af7c7"),
      bodySchema: updateSchema,
    },
    async ({ session, body }) => {
      if (body.action === "sync") return NextResponse.json(await syncAppSources(session.userId, body.sourceId));
      await setAppSourceEnabled(body.sourceId, body.enabled);
      await auditUserAction(session.userId, "app-source.toggle", {
        sourceId: body.sourceId,
        enabled: body.enabled,
      }, undefined, null);
      return NextResponse.json({ ok: true });
    },
  );
}

/* ── DELETE /api/app-sources?sourceId=xxx — remove a source ──── */

export async function DELETE(request: Request) {
  return withApiRoute(
    request,
    {
      permission: "user:manage",
      rateLimit: GENERAL_WRITE_LIMIT,
      errorMessage: apiCopy("apiCopy.failed.to.delete.f625b14e"),
    },
    async ({ session }) => {
      // Client historically uses ?sourceId=; idQuerySchema only accepts ?id=.
      // Accept either so Quick Services delete works and stays backward compatible.
      const parsed = parseSearchParams(
        request,
        z.object({
          id: z.string().trim().min(1).optional(),
          sourceId: z.string().trim().min(1).optional(),
        }).refine((v) => Boolean(v.id || v.sourceId), {
          message: "Missing id",
          path: ["id"],
        }),
      );
      const sourceId = (parsed.id ?? parsed.sourceId)!.trim();
      await deleteAppSource(sourceId);
      await auditUserAction(session.userId, "app-source.delete", { sourceId }, undefined, null);
      return NextResponse.json({ ok: true });
    },
  );
}
