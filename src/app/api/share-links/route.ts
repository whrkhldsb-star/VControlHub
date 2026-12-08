import { NextResponse } from "next/server";
import { z } from "zod";

import { withApiRoute } from "@/lib/http/api-guard";
import { GENERAL_WRITE_LIMIT } from "@/lib/http/rate-limit-presets";
import { idQuerySchema, parseSearchParams } from "@/lib/http/parse-search-params";
import {
  createShareLink,
  createShareLinkFromFileEntry,
  createShareLinksFromFileEntries,
  listShareLinkPage,
  revokeShareLink,
  SHARE_LINK_MAX_PAGE_SIZE,
  SHARE_LINK_STATUS_FILTERS,
} from "@/lib/share-link/service";
import { QUICK_SHARE_DEFAULT_EXPIRY_HOURS, SHARE_BATCH_MAX } from "@/lib/share-link/policy";
import { auditUserAction } from "@/lib/audit/service";
import { currentApiRequestLocale } from "@/lib/i18n/api-copy";
import { getServerLocale, t } from "@/lib/i18n/translations";

// Looked up when the body is checked, inside the request: as plain strings the messages below were read once,
// when the module loaded, and were Chinese for every caller.
const inRequestLanguage = (key: string, vars?: Record<string, string | number>) => () => t(key, currentApiRequestLocale() ?? "zh", vars);

const shareLinkPostSchema = z.object({
  fileEntryId: z.string().min(1).optional(),
  // Several files selected in the drive: one link each, all or none.
  fileEntryIds: z.array(z.string().min(1)).min(1).max(SHARE_BATCH_MAX, { error: inRequestLanguage("api.share.tooManyFiles", { max: SHARE_BATCH_MAX }) }).optional(),
  storageNodeId: z.string().min(1).optional(),
  path: z.string().min(1).optional(),
  entryType: z.enum(["FILE", "DIRECTORY"]).optional(),
  // The bounds the database can hold: 1e12 hours made an Invalid Date and 3e9 downloads overflowed int4, both 500s.
  name: z.string().max(255).optional(),
  expiresInHours: z.number().positive().max(24 * 3650).optional(),
  expiresIn: z.number().positive().max(24 * 3650).optional(),
  maxDownloads: z.number().int().positive().max(2_147_483_647).optional().nullable(),
  password: z.string().max(128).regex(/\S/u, { error: inRequestLanguage("backend.shareLink.passwordRequired") }).optional(),
  permissionLevel: z.enum(["preview", "download"]).optional(),
  quick: z.boolean().optional(),
})
  // A list of files stands alone; otherwise a file entry, or a node with a path, as before.
  .refine((data) => (data.fileEntryIds
    ? !data.fileEntryId && !data.storageNodeId && !data.path
    : Boolean(data.fileEntryId || (data.storageNodeId && data.path))), {
    error: inRequestLanguage("api.share.selectFileOrPath"),
  })
  .refine(
    (data) => data.permissionLevel !== "preview" || (!data.password && data.maxDownloads == null),
    { error: inRequestLanguage("api.share.previewPolicyConflict") },
  );

// Without parameters the response is the newest 200 shares, as before; `total`
// tells the caller whether more pages exist.
const shareLinkListQuerySchema = z.object({
  page: z.coerce.number().int().min(1).max(1_000_000).optional(),
  pageSize: z.coerce.number().int().min(1).max(SHARE_LINK_MAX_PAGE_SIZE).default(SHARE_LINK_MAX_PAGE_SIZE),
  status: z.enum(SHARE_LINK_STATUS_FILTERS).optional(),
  q: z.string().trim().max(200).optional(),
});

export const dynamic = "force-dynamic";

export async function GET(request: Request) {
  const locale = await getServerLocale();
  return withApiRoute(
    request,
    { permission: "share:read", errorMessage: t("api.share.operationFailed", locale) },
    async ({ session }) => {
      const query = parseSearchParams(request, shareLinkListQuerySchema);
      return NextResponse.json(await listShareLinkPage(session, query));
    },
  );
}

export async function POST(request: Request) {
  const locale = await getServerLocale();
  return withApiRoute(
    request,
    {
      permission: "share:create",
      optionalTokenPermissions: ["storage:read"],
      rateLimit: GENERAL_WRITE_LIMIT,
      errorMessage: t("api.share.operationFailed", locale),
      bodySchema: shareLinkPostSchema,
    },
    async ({ session, body: data }) => {
      // The one-click file-manager action is deliberately a short public
      // link. Advanced sharing remains the explicit route for custom expiry.
      const expiresInHours = data.quick
        ? QUICK_SHARE_DEFAULT_EXPIRY_HOURS
        : (data.expiresInHours ?? data.expiresIn);
      if (data.fileEntryIds) {
        const shares = await createShareLinksFromFileEntries({
          session,
          fileEntryIds: data.fileEntryIds,
          expiresInHours,
          maxDownloads: data.maxDownloads,
          password: data.password,
          permissionLevel: data.permissionLevel,
        });
        for (const { share } of shares) {
          await auditUserAction(session.userId, "share-link.create", { shareId: share.id }, undefined, session.currentTeamId);
        }
        return NextResponse.json({ shares }, { status: 201 });
      }
      const result = data.fileEntryId
        ? await createShareLinkFromFileEntry({
            session,
            fileEntryId: data.fileEntryId,
            name: data.name,
            expiresInHours,
            maxDownloads: data.maxDownloads,
            password: data.password,
            permissionLevel: data.permissionLevel,
          })
        : await createShareLink({
            session,
            storageNodeId: data.storageNodeId!,
            path: data.path!,
            entryType: data.entryType,
            name: data.name,
            expiresInHours,
            maxDownloads: data.maxDownloads,
            password: data.password,
            permissionLevel: data.permissionLevel,
          });
      await auditUserAction(session.userId, "share-link.create", { shareId: result.share.id }, undefined, session.currentTeamId);
      return NextResponse.json(
        // `indexing` (folder shares): how far the subfolders were indexed, and whether the share's file list may be partial.
        { share: result.share, token: result.token, ...("indexing" in result && result.indexing ? { indexing: result.indexing } : {}) },
        { status: 201 },
      );
    },
  );
}

export async function DELETE(request: Request) {
  const locale = await getServerLocale();
  return withApiRoute(
    request,
    {
      permission: "share:manage",
      rateLimit: GENERAL_WRITE_LIMIT,
      errorMessage: t("api.share.operationFailed", locale),
    },
    async ({ session }) => {
      const { id } = parseSearchParams(request, idQuerySchema);
      const share = await revokeShareLink(id, session.userId, session);
      await auditUserAction(session.userId, "share-link.delete", { shareId: id }, undefined, session.currentTeamId);
      return NextResponse.json({ share });
    },
  );
}
