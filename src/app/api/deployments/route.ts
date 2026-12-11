import { containsNul } from "@/lib/text/strip-nul";
import { sessionHasPermission } from "@/lib/auth/authorization";
import { canReadCommandBody } from "@/lib/command/visibility";
import { commandTemplateScopeWhere } from "@/lib/command-template/service";
import { canReadTemplateBody } from "@/lib/command-template/visibility";
import { localizeBuiltinTemplate } from "@/lib/command-template/builtin-labels";
import { prisma } from "@/lib/db";
import { apiCopy } from "@/lib/i18n/api-copy";
import { NextResponse } from "next/server";
import { z } from "zod";

import { auditUserAction } from "@/lib/audit/service";
import {
  createDeploymentRunFromTemplate,
  listDeploymentRuns,
  listDeploymentTemplatePage,
  listDeploymentTemplates,
} from "@/lib/deployment/service";
import { rolloutConcurrencySchema } from "@/lib/command/schema";
import { requestLocale, withApiRoute } from "@/lib/http/api-guard";
import { parseSearchParams } from "@/lib/http/parse-search-params";
import { GENERAL_READ_LIMIT, GENERAL_WRITE_LIMIT } from "@/lib/http/rate-limit-presets";

import { AppError, isAppError, ValidationError } from "@/lib/errors";
import { getErrorMessage } from "@/lib/http/error-message";
import { rejectOversizedFormBody } from "@/lib/http/form-body-limit";
import { MAX_NON_FILE_FORM_BYTES } from "@/lib/http/request-body";
import { t } from "@/lib/i18n/service-translations";
import { t as translatePage } from "@/lib/i18n/translations";
import { firstSchemaSentence } from "@/lib/i18n/schema-copy";
export const dynamic = "force-dynamic";

const deploymentKey = z.string().trim().min(1).max(300);
const templateLookup = z.object({ id: z.string().trim().min(1).max(128) });
const createDeploymentSchema = z.object({
  templateId: z.string().trim().min(1, "templateId is required"),
  serverIds: z
    .array(z.string().trim().min(1, "Target VPS is required"))
    .min(1, "At least 1 target VPS must be selected"),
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
        const row = await prisma.commandTemplate.findFirst({
          where: { id, ...commandTemplateScopeWhere(session) },
          select: { id: true, name: true, description: true, variables: true, isBuiltin: true, createdById: true, command: true },
        });
        if (!row) return NextResponse.json({ template: null });
        const locale = await requestLocale(request);
        const { name, description, variables } = localizeBuiltinTemplate(row, key => translatePage(key, locale));
        const showBody = row.isBuiltin || (sessionHasPermission(session, "command:read") && canReadTemplateBody(row, session));
        return NextResponse.json({ template: { id: row.id, name, description, variables, command: showBody ? row.command : "" } });
      }
      if (query.get("view") === "templates") {
        const after = query.get("after");
        if (after !== null && (!after || after.length > 128)) throw new ValidationError(apiCopy("apiCopy.alertIncident.invalidCursor"));
        const locale = await requestLocale(request);
        return NextResponse.json(await listDeploymentTemplatePage(session, key => translatePage(key, locale), after ?? undefined));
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
      return NextResponse.json({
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

function wantsHtmlResponse(request: Request) {
  return (request.headers.get("accept") || "").includes("text/html");
}

/** 303 back to /deployments; optional flash via ?error= or ?success=1. */
function redirectToDeployments(
  request: Request,
  options?: { error?: string; success?: boolean },
) {
  const url = new URL("/deployments", request.url);
  if (options?.error) url.searchParams.set("error", options.error);
  if (options?.success) url.searchParams.set("success", "1");
  return NextResponse.redirect(url, { status: 303 });
}

async function readRequestBody(request: Request) {
  const formData = await request.formData();
  for (const [key, value] of formData.entries()) {
    if (containsNul(key) || (typeof value === "string" && containsNul(value))) {
      throw new ValidationError(t("backend.http.requestContainsNul"), { field: "body" });
    }
  }
  const variablesJson = formData.get("variablesJson");
  let variables: Record<string, string> = {};
  if (typeof variablesJson === "string" && variablesJson.trim()) {
    try {
      variables = JSON.parse(variablesJson) as Record<string, string>;
    } catch {
      // A malformed variablesJson must not fall back to an empty set: the
      // deployment would run its template with unset variables — the worst
      // failure mode for a deploy pipeline (commands execute with missing
      // values and per-field overrides would silently mix in). Fail loudly.
      throw new ValidationError(t("backend.deployment.invalidVariablesJson"));
    }
    if (!variables || typeof variables !== "object" || Array.isArray(variables)) {
      throw new ValidationError(t("backend.deployment.invalidVariablesJson"));
    }
    if (containsNul(variables)) {
      throw new ValidationError(t("backend.http.requestContainsNul"), { field: "body" });
    }
  }
  for (const [key, value] of formData.entries()) {
    if (!key.startsWith("variables.") || typeof value !== "string") continue;
    const name = key.slice("variables.".length).trim();
    if (name) variables[name] = value;
  }
  return {
    templateId: formData.get("templateId"),
    serverIds: formData.getAll("serverIds"),
    variables,
    reason: formData.get("reason") || undefined,
    idempotencyKey: formData.get("idempotencyKey") ?? undefined,
  };
}

export async function POST(request: Request) {
  const contentType = request.headers.get("content-type") || "";
  const isFormSubmission = contentType.includes("application/x-www-form-urlencoded") || contentType.includes("multipart/form-data");
  // Form posts are parsed manually below — reject oversized / chunked bodies
  // up front (formData() would otherwise buffer unbounded bytes).
  const rejected = isFormSubmission
    ? rejectOversizedFormBody(request, MAX_NON_FILE_FORM_BYTES, {
        tooLargeMessage: t("backend.request.bodyTooLarge", await requestLocale(request)),
      })
    : null;
  if (rejected) return rejected;
  const options = {
    permission: "deploy:run" as const,
    rateLimit: GENERAL_WRITE_LIMIT,
    errorMessage: apiCopy("apiCopy.operation.failed.4e1af7c7"),
    ...(isFormSubmission ? {} : { bodySchema: createDeploymentSchema }),
  };
  return withApiRoute(
    request,
    // A launcher who may execute and approve commands can approve their own deployment (see the service).
    { ...options, optionalTokenPermissions: ["command:execute", "command:approve"] },
    async ({ session, body }) => {
      try {
        const parsed = isFormSubmission ? createDeploymentSchema.safeParse(await readRequestBody(request)) : { success: true as const, data: body };
        if (!parsed.success) {
          const message = firstSchemaSentence(parsed.error) ?? "Invalid deployment parameters";
          if (wantsHtmlResponse(request))
            return redirectToDeployments(request, { error: message });
          throw new ValidationError(message);
        }
        const key = deploymentKey.optional().safeParse(request.headers.get("idempotency-key") ?? parsed.data.idempotencyKey);
        if (!key.success) throw new ValidationError(firstSchemaSentence(key.error) ?? t("backend.command.idempotencyKeyInUse"));
        const idempotencyKey = key.data;
        const { canaryFirst, maxConcurrency, stopOnFailure, autoApprove, acknowledgeRisk, ...launch } = parsed.data;
        const deployment = await createDeploymentRunFromTemplate({
          ...launch,
          ...(idempotencyKey ? { idempotencyKey } : {}),
          requesterId: session.userId,
          ...(canaryFirst || stopOnFailure || maxConcurrency !== undefined ? { rollout: { canaryFirst, maxConcurrency, stopOnFailure } } : {}),
          ...(autoApprove ? { approval: { autoApprove, acknowledgeRisk } } : {}),
        }, session);
        await auditUserAction(session.userId, "deployment.create", {
          deploymentId: deployment.id,
          templateId: parsed.data.templateId,
          serverIds: parsed.data.serverIds,
          reason: parsed.data.reason ?? null,
          ...(canaryFirst ? { canaryFirst: true } : {}),
          ...(stopOnFailure ? { stopOnFailure: true } : {}),
          ...(autoApprove ? { autoApproveRequested: true } : {}),
        }, undefined, session.currentTeamId);
        if (wantsHtmlResponse(request)) {
          return redirectToDeployments(request, { success: true });
        }
        return NextResponse.json({ deployment }, { status: 201 });
      } catch (error) {
        // Re-throw typed AppErrors (e.g. ValidationError) so `withApiRoute`'s
        // `apiCatch` envelope preserves their `code` / `status` / `details`.
        // Only opaque errors (plain Error / unknown) get wrapped into a
        // generic INTERNAL_ERROR 500. TR-034 R2.
        if (isAppError(error)) throw error;
        const message = getErrorMessage(error, "Operation failed");
        if (wantsHtmlResponse(request))
          return redirectToDeployments(request, { error: message });
        throw new AppError({ code: "INTERNAL_ERROR", message: message, status: 500 });
      }
    },
  );
}
