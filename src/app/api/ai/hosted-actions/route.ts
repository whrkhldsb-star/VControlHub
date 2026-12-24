import { jsonResponse } from "@/lib/http/json-response";
/**
 * GET /api/ai/hosted-actions — 获取待审批的 AI 托管操作
 * POST /api/ai/hosted-actions — 创建托管操作（内部调用，AI chat route 使用）
 */


import { getPendingActions } from "@/lib/ai/hosted-service";
import { withApiRoute } from "@/lib/auth/api-guard";
import { GENERAL_READ_LIMIT } from "@/lib/http/rate-limit-presets";

export const dynamic = "force-dynamic";

export async function GET(request: Request) {
  return withApiRoute(request, { permission: "ai:chat", optionalTokenPermissions: ["ai:action:approve", "server:read", "server:ssh", "command:read", "command:create", "command:approve", "command:execute", "playbook:read", "playbook:run", "health:read"], rateLimit: GENERAL_READ_LIMIT }, async ({ session }) => {
    const actions = await getPendingActions(session);
    return jsonResponse({ actions });
  });
}
