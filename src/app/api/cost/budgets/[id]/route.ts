import { withApiRoute } from "@/lib/auth/api-guard";
import { GENERAL_WRITE_LIMIT } from "@/lib/http/rate-limit-presets";
import { auditUserAction } from "@/lib/auth/audit-log";
import { updateCostBudget, deleteCostBudget } from "@/lib/cost/service";
import { updateCostBudgetSchema } from "@/lib/cost/schema";
import { jsonResponse } from "@/lib/http/json-response";

export async function PATCH(request: Request, { params }: { params: Promise<{ id: string }> }) {
  return withApiRoute(request, { permission: "cost:manage", enforceExpectedTeam: true, rateLimit: GENERAL_WRITE_LIMIT, bodySchema: updateCostBudgetSchema }, async ({ session, body }) => {
    const { id } = await params;
    const budget = await updateCostBudget(id, body, session);
    await auditUserAction(session.userId, "cost.budget.update", { budgetId: id }, undefined, session.currentTeamId);
    return jsonResponse({ budget });
  });
}

export async function DELETE(request: Request, { params }: { params: Promise<{ id: string }> }) {
  return withApiRoute(request, { permission: "cost:manage", enforceExpectedTeam: true, rateLimit: GENERAL_WRITE_LIMIT }, async ({ session }) => {
    const { id } = await params;
    await deleteCostBudget(id, session);
    await auditUserAction(session.userId, "cost.budget.delete", { budgetId: id }, "WARNING", session.currentTeamId);
    return jsonResponse({ success: true });
  });
}
