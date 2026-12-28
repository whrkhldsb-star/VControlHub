import { sessionHasPermission } from "@/lib/auth/authorization";
import { canReadCommandBody } from "@/lib/command/visibility";
import { apiCopy } from "@/lib/i18n/api-copy";
import { z } from "zod";

import { auditUserAction } from "@/lib/auth/audit-log";
import {
  createDeploymentRunFromTemplate,
  getDeploymentTemplate,
  listDeploymentRuns,
  listDeploymentTemplatePage,
  listDeploymentTemplates,
} from "@/lib/deployment/service";
import { rolloutConcurrencySchema } from "@/lib/command/schema";
import { withApiRoute } from "@/lib/auth/api-guard";
import { requestLocale } from "@/lib/settings/request-locale";
import { parseSearchParams } from "@/lib/http/parse-search-params";
import { GENERAL_READ_LIMIT, GENERAL_WRITE_LIMIT } from "@/lib/http/rate-limit-presets";

import { ValidationError } from "@/lib/errors";
import { t } from "@/lib/i18n/service-translations";
import { t as translatePage } from "@/lib/i18n/translations";
import { firstSchemaSentence } from "@/lib/i18n/schema-copy";
import { jsonResponse } from "@/lib/http/json-response";
export const dynamic = "force-dynamic";

const deploymentKey = z.string().trim().min(1).max(300);
const templateLookup = z.object({ id: z.string().trim().min(1).max(128) });
const createDeploymentSchema = z.object({
  templateId: z.string().trim().min(1, "templateId is required"),
  serverIds: z
    .array(z.string().trim().min(1, "Target server is required"))
    .min(1, "At least 1 target server must be selected"),
  variables: z
    .record(z.string().max(64), z.string().max(16_384))
    .refine((obj) => Object.keys(obj).length <= 50)
    .default({}),
  reason: z.string().trim().max(500, "Reason must be at most 500 characters").optional(),
  idempotencyKey: deploymentKey.optional(),
  // Rollout of a multi-server deployment (ignored for one target).
  canaryFirst: z.boolean().optional(),
  maxConcurrency: rolloutConcurrencySchema.optional(),
  stopOnFailure: z.boolean().optional(),
  // The launcher approves what they launch. Only honoured where they may approve their own requests.
  autoApprove: z.boolean().optional(),
  acknowledgeRisk: z.boolean().optional(),
});

export async function GET(request: Request) {
  return withApiRoute(
    request,
    { permission: "deploy:read", rateLimit: GENERAL_READ_LIMIT, optionalTokenPermissions: ["server:read", "command:read", "command:approve"], errorMessage: apiCopy("apiCopy.failed.to.fetch.deployment.list.fa66fa85") },
    async ({ session }) => {
      const query = new URL(request.url).searchParams;
      if (query.get("view") === "template") {
        const { id } = parseSearchParams(request, templateLookup);
        const locale = await requestLocale(request);
        const template = await getDeploymentTemplate(id, session, key => translatePage(key, locale));
        return jsonResponse({ template });
      }
      if (query.get("view") === "templates") {
        const after = query.get("after");
        if (after !== null && (!after || after.length > 128)) throw new ValidationError(apiCopy("apiCopy.alertIncident.invalidCursor"));
        const locale = await requestLocale(request);
        return jsonResponse(await listDeploymentTemplatePage(session, key => translatePage(key, locale), after ?? undefined));
      }
      const [deployments, templates] = await Promise.all([
        listDeploymentRuns(session),
        listDeploymentTemplates(session),
      ]);
      const canRead = sessionHasPermission(session, "command:read");
      const canApprove = sessionHasPermission(session, "command:approve");
      const visible = (owner: string | null) => canRead && canReadCommandBody(session.userId, owner, canApprove);
      const projectTemplate = (template: (typeof templates)[number]) => (template.isBuiltin || visible(template.createdById)) ? template
        : { ...template, command: "", rollbackCommand: null };
      return jsonResponse({
        templates: templates.map(projectTemplate),
        deployments: deployments.map(run => ({
          ...run,
          ...(!visible(run.createdBy) && { renderedCommand: "", variables: {}, errorMessage: null }),
          template: projectTemplate(run.template),
          snapshot: run.snapshot && (visible(run.snapshot.createdBy) ? run.snapshot
            : { ...run.snapshot, deployCommand: "", rollbackCommand: null, variables: {} }),
          rollbackAttempts: run.rollbackAttempts.map(attempt => (visible(run.snapshot?.createdBy ?? run.createdBy) && visible(attempt.createdBy)) ? attempt
            : { ...attempt, rollbackCommand: "", reason: null, errorMessage: null }),
        })),
      });
    },
  );
}

export async function POST(request: Request) {
  return withApiRoute(
    request,
    {
      permission: "deploy:run",
      rateLimit: GENERAL_WRITE_LIMIT,
      errorMessage: apiCopy("apiCopy.operation.failed.4e1af7c7"),
      bodySchema: createDeploymentSchema,
      // A launcher who may execute and approve commands can approve their own deployment (see the service).
      optionalTokenPermissions: ["command:execute", "command:approve", "command:read"],
    },
    async ({ session, body }) => {
      const key = deploymentKey.optional().safeParse(request.headers.get("idempotency-key") ?? body.idempotencyKey);
      if (!key.success) throw new ValidationError(firstSchemaSentence(key.error) ?? t("backend.command.idempotencyKeyInUse"));
      const { canaryFirst, maxConcurrency, stopOnFailure, autoApprove, acknowledgeRisk, ...launch } = body;
      const deployment = await createDeploymentRunFromTemplate({
        ...launch,
        ...(key.data ? { idempotencyKey: key.data } : {}),
        requesterId: session.userId,
        ...(canaryFirst || stopOnFailure || maxConcurrency !== undefined ? { rollout: { canaryFirst, maxConcurrency, stopOnFailure } } : {}),
        ...(autoApprove ? { approval: { autoApprove, acknowledgeRisk } } : {}),
      }, session);
      await auditUserAction(session.userId, "deployment.create", {
        deploymentId: deployment.id,
        templateId: body.templateId,
        serverIds: body.serverIds,
        reason: body.reason ?? null,
        ...(canaryFirst ? { canaryFirst: true } : {}),
        ...(stopOnFailure ? { stopOnFailure: true } : {}),
        ...(autoApprove ? { autoApproveRequested: true } : {}),
      }, undefined, deployment.teamId ?? session.currentTeamId);
      const visible = sessionHasPermission(session, "command:read")
        ? deployment : { ...deployment, renderedCommand: "", variables: {}, errorMessage: null };
      return jsonResponse({ deployment: visible }, { status: 201 });
    },
  );
}
