import { z } from "zod";

import { withApiRoute } from "@/lib/auth/api-guard";
import { GENERAL_WRITE_LIMIT } from "@/lib/http/rate-limit-presets";
import { parseSearchParams } from "@/lib/http/parse-search-params";
import {
  createShareLink,
  createShareLinkFromFileEntry,
  createShareLinksFromFileEntries,
  deleteShareLink,
  listShareLinkPage,
  previewInactiveSharePurge,
  purgeInactiveShareLinks,
  revokeShareLink,
  SHARE_LINK_MAX_PAGE_SIZE,
  SHARE_LINK_STATUS_FILTERS,
  updateShareLink,
} from "@/lib/share-link/service";
import { apiCopy } from "@/lib/i18n/api-copy";
import { INACTIVE_SHARE_SCOPES, QUICK_SHARE_DEFAULT_EXPIRY_HOURS, SHARE_BATCH_MAX } from "@/lib/share-link/policy";
import { auditUserAction } from "@/lib/auth/audit-log";
import { currentApiRequestLocale } from "@/lib/i18n/api-copy";
import { getServerLocale, t } from "@/lib/i18n/translations";
import { jsonResponse } from "@/lib/http/json-response";
import { purgeConfirmation, readConfirmation } from "@/lib/operations/confirmation";

// Looked up when the body is checked, inside the request: as plain strings the messages below were read once,
// when the module loaded, and were Chinese for every caller.
const inRequestLanguage = (key: string, vars?: Record<string, string | number>) => () => t(key, currentApiRequestLocale() ?? "zh", vars);

const shareLinkPostSchema = z.object({
  requestId: z.uuid().optional(),
  fileEntryId: z.string().min(1).optional(),
  downloadTaskId: z.string().trim().min(1).optional(),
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
  .refine((data) => {
    if (data.downloadTaskId) return !data.fileEntryId && !data.fileEntryIds && !data.storageNodeId && !data.path && !data.entryType;
    if (data.fileEntryIds) return !data.fileEntryId && !data.storageNodeId && !data.path;
    return Boolean(data.fileEntryId || (data.storageNodeId && data.path));
  }, {
    error: inRequestLanguage("api.share.selectFileOrPath"),
  })
  .refine(
    (data) => data.permissionLevel !== "preview" || (!data.password && data.maxDownloads == null),
    { error: inRequestLanguage("api.share.previewPolicyConflict") },
  );

/**
 * PATCH: change an active link. null takes a setting off: no expiry, no download limit, no password,
 * the file's own name.
 */
const shareLinkPatchSchema = z.object({
  id: z.string().trim().min(1),
  expiresInHours: z.number().positive().max(24 * 3650).nullable().optional(),
  maxDownloads: z.number().int().positive().max(2_147_483_647).nullable().optional(),
  password: z.string().max(128).regex(/\S/u, { error: inRequestLanguage("backend.shareLink.passwordRequired") }).nullable().optional(),
  name: z.string().max(255).nullable().optional(),
}).refine(
  (data) => data.expiresInHours !== undefined || data.maxDownloads !== undefined || data.password !== undefined || data.name !== undefined,
  { error: () => apiCopy("apiCopy.share.editNothing") },
);

/**
 * DELETE ?id=…           revokes the link (as before);
 * DELETE ?id=…&remove=1  deletes the record of a revoked or expired link;
 * DELETE ?purge=…        deletes every revoked and/or expired link the caller manages.
 */
const shareLinkDeleteQuerySchema = z.object({
  id: z.string().trim().min(1).optional(),
  remove: z.literal("1").optional(),
  purge: z.enum(INACTIVE_SHARE_SCOPES).optional(),
}).refine((query) => (query.purge ? !query.id && !query.remove : Boolean(query.id)), {
  error: () => apiCopy("apiCopy.share.deleteTarget"),
});

// Without parameters the response is the newest 200 shares, as before; `total`
// tells the caller whether more pages exist.
const shareLinkListQuerySchema = z.object({
  requestId: z.uuid().optional(),
  page: z.coerce.number().int().min(1).max(1_000_000).optional(),
  pageSize: z.coerce.number().int().min(1).max(SHARE_LINK_MAX_PAGE_SIZE).default(SHARE_LINK_MAX_PAGE_SIZE),
  status: z.enum(SHARE_LINK_STATUS_FILTERS).optional(),
  q: z.string().trim().max(200).optional(),
});

export const dynamic = "force-dynamic";

export async function GET(request: Request) {
  const locale = await getServerLocale();
  if (new URL(request.url).searchParams.has("previewPurge")) {
    return withApiRoute(request, { permission: "share:manage", errorMessage: t("api.share.operationFailed", locale) }, async ({ session }) => {
      const { previewPurge } = parseSearchParams(request, z.object({ previewPurge: z.enum(INACTIVE_SHARE_SCOPES) }));
      return jsonResponse(await previewInactiveSharePurge(session, previewPurge));
    });
  }
  return withApiRoute(
    request,
    { permission: "share:read", errorMessage: t("api.share.operationFailed", locale) },
    async ({ session }) => {
      const query = parseSearchParams(request, shareLinkListQuerySchema);
      return jsonResponse(await listShareLinkPage(session, query));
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
          requestId: data.requestId,
          fileEntryIds: data.fileEntryIds,
          expiresInHours,
          maxDownloads: data.maxDownloads,
          password: data.password,
          permissionLevel: data.permissionLevel,
        });
        for (const { share } of shares) {
          await auditUserAction(session.userId, "share-link.create", { shareId: share.id }, undefined, session.currentTeamId);
        }
        return jsonResponse({ shares }, { status: 201 });
      }
      const options = {
        session, requestId: data.requestId, name: data.name, expiresInHours, maxDownloads: data.maxDownloads,
        password: data.password, permissionLevel: data.permissionLevel,
      };
      let result;
      if (data.downloadTaskId) {
        const { readDownloadForShare } = await import("@/lib/downloads/service");
        const downloadTarget = await readDownloadForShare(session, data.downloadTaskId, locale);
        result = await createShareLinkFromFileEntry({ ...options, downloadTarget });
      } else if (data.fileEntryId) {
        result = await createShareLinkFromFileEntry({ ...options, fileEntryId: data.fileEntryId });
      } else {
        result = await createShareLink({
          ...options, storageNodeId: data.storageNodeId!, path: data.path!, entryType: data.entryType,
        });
      }
      await auditUserAction(session.userId, "share-link.create", { shareId: result.share.id }, undefined, session.currentTeamId);
      return jsonResponse(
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
      const query = parseSearchParams(request, shareLinkDeleteQuerySchema);
      if (query.purge) {
        const { revision, acknowledged } = readConfirmation(purgeConfirmation, request.headers);
        const result = await purgeInactiveShareLinks(session, query.purge, { revision, allCustomers: acknowledged });
        return jsonResponse(result);
      }
      const id = query.id!;
      if (query.remove) {
        const result = await deleteShareLink(id, session);
        await auditUserAction(session.userId, "share-link.purge", { shareId: id, deleted: 1 }, undefined, session.currentTeamId);
        return jsonResponse(result);
      }
      const share = await revokeShareLink(id, session.userId, session);
      await auditUserAction(session.userId, "share-link.delete", { shareId: id }, undefined, session.currentTeamId);
      return jsonResponse({ share });
    },
  );
}

export async function PATCH(request: Request) {
  const locale = await getServerLocale();
  return withApiRoute(
    request,
    {
      permission: "share:manage",
      rateLimit: GENERAL_WRITE_LIMIT,
      errorMessage: t("api.share.operationFailed", locale),
      bodySchema: shareLinkPatchSchema,
    },
    async ({ session, body }) => {
      const { id, ...patch } = body;
      const share = await updateShareLink(id, session, patch);
      // What changed, never the password itself.
      await auditUserAction(session.userId, "share-link.update", {
        shareId: id,
        ...(patch.expiresInHours !== undefined ? { expiresInHours: patch.expiresInHours } : {}),
        ...(patch.maxDownloads !== undefined ? { maxDownloads: patch.maxDownloads } : {}),
        ...(patch.password !== undefined ? { password: patch.password === null ? "removed" : "changed" } : {}),
        ...(patch.name !== undefined ? { name: share.name } : {}),
      }, undefined, session.currentTeamId);
      return jsonResponse({ share });
    },
  );
}
