/**
 * POST /api/servers/[id]/file-proxy — 在目标服务器上启动/管理文件代理
 * GET  /api/servers/[id]/file-proxy — 获取文件代理状态
 * DELETE /api/servers/[id]/file-proxy — 停止文件代理
 *
 * 实现方式：通过 SSH 在目标服务器上启动一个临时 Python HTTP 服务器
 * 支持直连模式：浏览器直接从目标服务器获取文件内容
 */

import { withApiRoute } from "@/lib/auth/api-guard";
import { sessionHasPermission } from "@/lib/auth/authorization";
import type { SessionPayload } from "@/lib/auth/session";
import { ForbiddenError } from "@/lib/errors";
import { UPLOAD_LIMIT, GENERAL_READ_LIMIT } from "@/lib/http/rate-limit-presets";
import { getServerLocale, t, type Locale } from "@/lib/i18n/translations";
import { manageFileProxy } from "@/lib/server/file-proxy";
import { assertServerTeamAccess } from "@/lib/server/team-access";
import { jsonResponse } from "@/lib/http/json-response";

export const dynamic = "force-dynamic";

async function handleFileProxy(
  session: SessionPayload, id: string, locale: Locale,
  operation: "status" | "start" | "stop", origin: string | null = null,
) {
  if (!sessionHasPermission(session, "storage:manage-node")) {
    throw new ForbiddenError(t("backend.storageHardening.access.noPermission", locale));
  }
  const access = await assertServerTeamAccess(session, id, operation === "status" ? "fileRead" : "manage");
  if (!access.ok) return access.response;
  const connect = await assertServerTeamAccess(session, id, "connect");
  if (!connect.ok) return connect.response;
  if (operation === "start") {
    const read = await assertServerTeamAccess(session, id, "fileRead");
    if (!read.ok) return read.response;
  }

  const result = await manageFileProxy(session, id, access.server.teamId, locale, operation, origin);
  return result
    ? jsonResponse(result)
    : jsonResponse({ error: t("apiServersFileProxy.missingPublicUrl", locale) }, { status: 400 });
}

export async function GET(request: Request, { params }: { params: Promise<{ id: string }> }) {
  const locale = await getServerLocale();
  return withApiRoute(request, {
    permission: "server:ssh", optionalTokenPermissions: ["storage:manage-node"], rateLimit: GENERAL_READ_LIMIT, errorMessage: t("apiServersFileProxy.getErrorMessage", locale),
  }, async ({ session }) => handleFileProxy(session, (await params).id, locale, "status"));
}

export async function POST(request: Request, { params }: { params: Promise<{ id: string }> }) {
  const locale = await getServerLocale();
  return withApiRoute(request, {
    permission: "server:ssh", optionalTokenPermissions: ["storage:manage-node"], rateLimit: UPLOAD_LIMIT, errorMessage: t("apiServersFileProxy.startErrorMessage", locale),
  }, async ({ session }) => handleFileProxy(session, (await params).id, locale, "start", request.headers.get("origin")));
}

export async function DELETE(request: Request, { params }: { params: Promise<{ id: string }> }) {
  const locale = await getServerLocale();
  return withApiRoute(request, {
    permission: "server:ssh", optionalTokenPermissions: ["storage:manage-node"], rateLimit: UPLOAD_LIMIT, errorMessage: t("apiServersFileProxy.stopErrorMessage", locale),
  }, async ({ session }) => handleFileProxy(session, (await params).id, locale, "stop"));
}
