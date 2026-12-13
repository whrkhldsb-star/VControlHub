
import { auditUserAction } from "@/lib/auth/audit-log";
import { deleteIdentityTemplate, identityTemplateInputSchema, updateIdentityTemplate } from "@/lib/auth/identity-template-service";
import { withApiRoute } from "@/lib/auth/api-guard";
import { GENERAL_WRITE_LIMIT } from "@/lib/http/rate-limit-presets";
import { jsonResponse } from "@/lib/http/json-response";

export const dynamic = "force-dynamic";

type Params = { params: Promise<{ id: string }> };

export async function PATCH(request: Request, { params }: Params) {
  return withApiRoute(
    request,
    { permission: "team:manage", rateLimit: GENERAL_WRITE_LIMIT, bodySchema: identityTemplateInputSchema },
    async ({ session, body }) => {
      const { id } = await params;
      const template = await updateIdentityTemplate(id, body);
      await auditUserAction(session.userId, "identity_template.update", { templateId: id, name: template.name, permissions: template.permissions }, "WARNING");
      return jsonResponse({ template });
    },
  );
}

export async function DELETE(request: Request, { params }: Params) {
  return withApiRoute(request, { permission: "team:manage", rateLimit: GENERAL_WRITE_LIMIT }, async ({ session }) => {
    const { id } = await params;
    await deleteIdentityTemplate(id);
    await auditUserAction(session.userId, "identity_template.delete", { templateId: id }, "WARNING");
    return jsonResponse({ success: true });
  });
}
