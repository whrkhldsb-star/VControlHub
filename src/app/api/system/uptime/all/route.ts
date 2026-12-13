/**
 * API: GET /api/system/uptime/all
 * 返回当前会话可见服务器 90 天的 uptime 数据（含今天）
 */
import { NextRequest } from "next/server";

import { withApiRoute } from "@/lib/auth/api-guard";
import { getAllUptimeDataInternal } from "@/lib/uptime/internal";
import { jsonResponse } from "@/lib/http/json-response";

export async function GET(request: NextRequest) {
  return withApiRoute(request, { permission: "server:read" }, async ({ session }) => {
    const result = await getAllUptimeDataInternal({ session });
    return jsonResponse(result);
  });
}
