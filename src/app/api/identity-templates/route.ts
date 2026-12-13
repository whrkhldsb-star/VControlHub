
import { auditUserAction } from "@/lib/auth/audit-log";
import { createIdentityTemplate, identityTemplateInputSchema, listIdentityTemplates } from "@/lib/auth/identity-template-service";
import { withApiRoute } from "@/lib/auth/api-guard";
import { GENERAL_WRITE_LIMIT } from "@/lib/http/rate-limit-presets";
import { jsonResponse } from "@/lib/http/json-response";

export const dynamic = "force-dynamic";

export async function GET(request: Request) {
  return withApiRoute(request, { permission: "team:manage" }, async () =>
    jsonResponse({ templates: await listIdentityTemplates() }),
  );
}

export async function POST(request: Request) {
  return withApiRoute(
    request,
    { permission: "team:manage", rateLimit: GENERAL_WRITE_LIMIT, bodySchema: identityTemplateInputSchema },
    async ({ session, body }) => {
      const template = await createIdentityTemplate(body, session.userId);
      await auditUserAction(session.userId, "identity_template.create", { templateId: template.id, name: template.name });
      return jsonResponse({ template }, { status: 201 });
    },
  );
}
