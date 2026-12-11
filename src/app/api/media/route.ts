import { apiCopy } from "@/lib/i18n/api-copy";
import { z } from "zod";

import { NextResponse } from "next/server";

import { withApiRoute } from "@/lib/http/api-guard";
import { GENERAL_READ_LIMIT, GENERAL_WRITE_LIMIT } from "@/lib/http/rate-limit-presets";
import { parseSearchParams } from "@/lib/http/parse-search-params";
import { decodeExpectedTeam } from "@/lib/http/expected-team";
import { ConflictError } from "@/lib/errors";
import { t } from "@/lib/i18n/service-translations";
import { indexMediaSourceFolders, listMediaPage, MEDIA_MAX_PAGE_SIZE, scanMediaFromFileEntries } from "@/lib/media/service";

import { auditUserAction } from "@/lib/audit/service";
import { admitLegacyMediaScan, enqueueMediaScan, mediaScanStatus } from "@/lib/media/scan-job";
export const dynamic = "force-dynamic";

export async function GET(request: Request) {
  if (new URL(request.url).searchParams.get("job") === "1") {
    return withApiRoute(request, { permission: "media:manage", rateLimit: GENERAL_READ_LIMIT }, async ({ session }) => {
      const { id, scope } = parseSearchParams(request, z.object({ id: z.string().min(1).max(128).optional(), scope: z.string().min(1).max(256).optional() }));
      // The expected-team header is write-only. A stale tab must not restore the new customer's latest scan.
      if (scope !== undefined) {
        const expected = decodeExpectedTeam(scope);
        if (expected === undefined || expected !== (session.currentTeamId ?? null)) throw new ConflictError(t("api.auth.customerContextChanged"));
      }
      return NextResponse.json({ job: await mediaScanStatus(session, id) }, { headers: { "Cache-Control": "private, no-store" } });
    });
  }
  return withApiRoute(
    request,
    { permission: "storage:read", rateLimit: GENERAL_READ_LIMIT, errorMessage: apiCopy("apiCopy.failed.to.fetch.media.list.74ffa9e4") },
    async ({ session }) => {
      const { type, q, favorite, tag, page, pageSize } = parseSearchParams(
        request,
        z.object({
          type: z.enum(["image", "video", "audio"]).optional(),
          q: z.string().trim().min(1).optional(),
          favorite: z
            .string()
            .optional()
            .transform((value) => value === "1"),
          tag: z.string().trim().min(1).optional(),
          page: z.coerce.number().int().min(1).default(1),
          pageSize: z.coerce.number().int().min(1).max(MEDIA_MAX_PAGE_SIZE).default(MEDIA_MAX_PAGE_SIZE),
        }),
      );

      const filters = { mediaType: type, q, favorite: favorite ? true : undefined, tag, session };
      return NextResponse.json(await listMediaPage({ ...filters, page, pageSize }));
    },
  );
}

export async function POST(request: Request) {
  return withApiRoute(
    request,
    {
      permission: "media:manage",
      enforceExpectedTeam: true,
      rateLimit: GENERAL_WRITE_LIMIT,
      errorMessage: apiCopy("apiCopy.operation.failed.4e1af7c7"),
    },
    async ({ session }) => {
      const search = new URL(request.url).searchParams;
      if (search.get("job") === "1") {
        const { nodeId, requestKey } = parseSearchParams(request, z.object({ nodeId: z.string().min(1).max(128).optional(), requestKey: z.uuid().optional() }));
        return NextResponse.json({ job: await enqueueMediaScan(session, nodeId ?? null, requestKey ?? null) }, { status: 202 });
      }
      const release = await admitLegacyMediaScan();
      // Keep the split-stage and combined synchronous contracts for existing callers.
      if (search.get("scan") === "0") {
        let indexing: Awaited<ReturnType<typeof indexMediaSourceFolders>>;
        try {
          indexing = await indexMediaSourceFolders(session);
        } finally {
          await release();
        }
        await auditUserAction(session.userId, "media.scan", {
          stage: "index",
          indexedDirectories: indexing.directories,
          indexPartial: indexing.partial,
          indexErrors: indexing.errorCount,
        }, undefined, session.currentTeamId);
        return NextResponse.json({ stage: "index", indexing });
      }
      let result: Awaited<ReturnType<typeof scanMediaFromFileEntries>>;
      try {
        // The scan reads the file index, so the folders are indexed first, subfolders included (S3-P1-6);
        // `?index=0` scans what is already indexed. Bounded: `indexing.partial` says when part was left out.
        const indexFolders = search.get("index") !== "0";
        result = await scanMediaFromFileEntries(session.userId, session, { indexFolders });
      } finally {
        await release();
      }
      // What the scan indexed (`upserted`), of which new (`created`) and changed (`updated`), and what it removed.
      await auditUserAction(session.userId, "media.scan", {
        scanned: result.scanned,
        upserted: result.upserted,
        removed: result.removed,
        created: result.created,
        updated: result.updated,
        durationMs: result.durationMs,
        ...(result.indexing
          ? { indexedDirectories: result.indexing.directories, indexPartial: result.indexing.partial, indexErrors: result.indexing.errorCount }
          : {}),
      }, undefined, session.currentTeamId);
      return NextResponse.json(result);
    },
  );
}
