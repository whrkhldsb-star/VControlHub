/**
 * API: GET /api/servers/[id]/uptime
 * 返回某台服务器 90 天的 uptime 数据（含今天）
 */
import { NextRequest, NextResponse } from "next/server";

import { getServerUptime } from "@/lib/health/service-metrics";
import { withApiRoute } from "@/lib/auth/api-guard";
import { GENERAL_READ_LIMIT } from "@/lib/http/rate-limit-presets";
import { assertServerTeamAccess } from "@/lib/server/team-access";

export async function GET(
  request: NextRequest,
  { params }: { params: Promise<{ id: string }> },
) {
  return withApiRoute(request, { permission: "server:read", rateLimit: GENERAL_READ_LIMIT }, async ({ session }) => {
    const { id } = await params;
    const teamAccess = await assertServerTeamAccess(session, id);
    if (!teamAccess.ok) return teamAccess.response;
    return NextResponse.json({ data: await getServerUptime(id) });
  });
}