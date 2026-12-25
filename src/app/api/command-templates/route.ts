import { apiCopy } from "@/lib/i18n/api-copy";
import { z } from "zod";
import { listTemplatePage, createTemplate, updateTemplate, deleteTemplate } from "@/lib/command-template/service";
import { TEMPLATE_LIST_MAX_OFFSET } from "@/lib/command-template/list-limits";
import { auditUserAction } from "@/lib/auth/audit-log";
import { sessionHasPermission } from "@/lib/auth/authorization";
import type { SessionPayload } from "@/lib/auth/session";
import { isGlobalTeamManager, teamCreateData } from "@/lib/auth/team-scope";
import { withApiRoute } from "@/lib/auth/api-guard";
import { requestLocale } from "@/lib/settings/request-locale";
import { GENERAL_READ_LIMIT, GENERAL_WRITE_LIMIT } from "@/lib/http/rate-limit-presets";
import { idQuerySchema, parseSearchParams } from "@/lib/http/parse-search-params";
import { createCommandTemplateSchema, updateCommandTemplateSchema } from "@/lib/command/schema";

import { ValidationError } from "@/lib/errors";
import { localizeBuiltinTemplate } from "@/lib/command-template/builtin-labels";
import { serializeTemplateForViewer, type TemplateActor } from "@/lib/command-template/visibility";
import { t as translate } from "@/lib/i18n/translations";
import { jsonResponse } from "@/lib/http/json-response";
export const dynamic = "force-dynamic";

function auditTemplateDetail(template: { id: string; name?: string | null; isBuiltin?: boolean | null; tags?: string[] | null; variables?: string[] | null }) {
  return {
    templateId: template.id,
    name: template.name ?? null,
    isBuiltin: Boolean(template.isBuiltin),
    tagCount: template.tags?.length ?? 0,
    variableCount: template.variables?.length ?? 0,
  };
}

/** The same rule as templateActorFor (lib/command-template/visibility), which the templates page applies. */
function templateActor(session: SessionPayload): TemplateActor {
  return {
    userId: session.userId,
    // Cross-user template cleanup: a platform administrator (role:manage), or whoever governs deployments and
    // approves commands inside the active customer (customer_admin). updateTemplate/deleteTemplate stay scoped
    // by commandTemplateScopeWhere, so this never reaches another customer's rows.
    canManageAll: sessionHasPermission(session, "role:manage")
      || (sessionHasPermission(session, "deploy:manage") && sessionHasPermission(session, "command:approve")),
  };
}

/** `offset`: where the page starts, for the list's "load more" (the first page when absent). */
const templateListQuerySchema = z.object({
  offset: z.coerce.number().int().min(0).max(TEMPLATE_LIST_MAX_OFFSET).default(0),
});

export async function GET(request: Request) {
  return withApiRoute(request, { permission: "command:read", rateLimit: GENERAL_READ_LIMIT, optionalTokenPermissions: ["command:approve"], errorStatus: 500, errorMessage: apiCopy("apiCopy.server.error.dfe0c2e8"), querySchema: templateListQuerySchema }, async ({ session, query }) => {
    const locale = await requestLocale(request);
    const page = await listTemplatePage(session, undefined, query.offset);
    const templates = page.rows.map((row) => localizeBuiltinTemplate(row, (key) => translate(key, locale)));
    // Another author's command bodies stay hidden from non-approvers, as on /deployments; each row
    // also says so, and whether this reader may change it.
    const actor = templateActor(session);
    const serialized = templates.map((row) => serializeTemplateForViewer(row, session, actor));
    return jsonResponse({ templates: serialized, truncated: page.truncated, limit: page.limit, offset: page.offset, total: page.total });
  });
}

export async function POST(request: Request) {
  return withApiRoute(request, { permission: "command:create", rateLimit: GENERAL_WRITE_LIMIT, errorStatus: 400, errorMessage: apiCopy("apiCopy.creation.failed.f81581a7"), bodySchema: createCommandTemplateSchema }, async ({ session, body }) => {
    const teamId = isGlobalTeamManager(session)
      ? (session.currentTeamId ?? null)
      : (teamCreateData(session).teamId ?? null);
    const template = await createTemplate({
      name: body.name, description: body.description, command: body.command, rollbackCommand: body.rollbackCommand,
      variables: body.variables, tags: body.tags, createdById: session.userId || undefined, teamId: teamId ?? null,
    });
    await auditUserAction(session.userId, "command_template.create", auditTemplateDetail(template), undefined, session.currentTeamId);
    return jsonResponse({ template });
  });
}

export async function PATCH(request: Request) {
  return withApiRoute(request, { permission: "command:create", rateLimit: GENERAL_WRITE_LIMIT, errorStatus: 400, errorMessage: apiCopy("apiCopy.update.failed.e58282fd"), bodySchema: updateCommandTemplateSchema }, async ({ session, body }) => {
    const { id, ...updates } = body;
    const result = await updateTemplate(id, updates, templateActor(session), session);
    await auditUserAction(session.userId, "command_template.update", auditTemplateDetail(result), undefined, session.currentTeamId);
    return jsonResponse({ template: result });
  });
}

export async function DELETE(request: Request) {
  return withApiRoute(request, { permission: "command:create", rateLimit: GENERAL_WRITE_LIMIT, errorStatus: 400, errorMessage: apiCopy("apiCopy.delete.failed.8727e2ba") }, async ({ session }) => {
    const { id } = parseSearchParams(request, idQuerySchema);
    if (!id) throw new ValidationError(apiCopy("apiCopy.missing.template.id.14620eb3"));
    const deleted = await deleteTemplate(id, templateActor(session), session);
    await auditUserAction(session.userId, "command_template.delete", auditTemplateDetail(deleted), undefined, session.currentTeamId);
    return jsonResponse({ success: true });
  });
}
