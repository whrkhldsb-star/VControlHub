import { NextResponse } from "next/server";
import { apiCopy } from "@/lib/i18n/api-copy";
import { z } from "zod";
import { sessionHasPermission } from "@/lib/auth/authorization";
import { cancelCommandRequest, createCommandRequest, listCommandRequestPage, type CommandRequestListFilter, type CommandRequestListOptions } from "@/lib/command/service";
import { createCommandSchema, MAX_PUBLIC_COMMAND_TARGETS } from "@/lib/command/schema";
import { ForbiddenError } from "@/lib/errors";
import { withApiRoute } from "@/lib/auth/api-guard";
import { COMMAND_LIMIT } from "@/lib/http/rate-limit-presets";
import { auditUserAction } from "@/lib/auth/audit-log";
import { isCommandDerivedTitle } from "@/lib/audit/command-title";
import { auditTargetNames, commandExcerpt, commandRecordSeverity } from "@/lib/audit/command-record";
import { maskSecretsOnly } from "@/lib/command/output-masker";
import { jsonResponse } from "@/lib/http/json-response";

export const dynamic = "force-dynamic";

const submitCommandRequestBodySchema = createCommandSchema
  .omit({ requesterId: true, submissionMode: true })
  .extend({
    submissionMode: z.enum(["user", "assistant"]).optional(),
    serverIds: createCommandSchema.shape.serverIds.refine(
      (ids) => ids.length <= MAX_PUBLIC_COMMAND_TARGETS,
      `At most ${MAX_PUBLIC_COMMAND_TARGETS} target VPS can be selected`,
    ),
  });

const cancelCommandRequestBodySchema = z.object({
  action: z.literal("cancel"),
  commandRequestId: z.string().trim().min(1, "Command request is required").optional(),
  id: z.string().trim().min(1, "Command request is required").optional(),
  reason: z.string().trim().max(500, "Cancellation reason must be at most 500 characters").optional(),
}).refine((body) => Boolean(body.commandRequestId ?? body.id), {
  message: "Command request is required",
  path: ["commandRequestId"],
});

type CommandOrigin = NonNullable<CommandRequestListOptions["origin"]>;
const ALLOWED_LIST_FILTERS = new Set<CommandRequestListFilter>(["waiting_on_me", "my_submissions", "open", "history", "all"]);
const ALLOWED_ORIGINS = new Set<CommandOrigin>(["USER_UI", "AI_CHAT", "AI_AUTOMATION", "DEPLOYMENT", "DEPLOYMENT_ROLLBACK", "SCHEDULED_TASK", "PLAYBOOK", "API"]);

export async function GET(request: Request) {
  // The stale-RUNNING sweep belongs to the maintenance worker: running
  // it on every list load made each refresh of the approval page a write path.
  return withApiRoute(request, { permission: "command:read", optionalTokenPermissions: ["server:read", "command:approve"] }, async (ctx) => {
    // The approvals page shows a command's text to reviewers and to whoever submitted it; this list gave every
    // reader all of them. Someone else's text is left out here too.
    const params = new URL(request.url).searchParams;
    const cursor = params.get("cursor") || undefined;
    const rawFilter = params.get("filter") === "all_open" ? "open" : (params.get("filter") || undefined);
    const rawOrigin = params.get("origin") || undefined;
    const filter = rawFilter && ALLOWED_LIST_FILTERS.has(rawFilter as CommandRequestListFilter)
      ? (rawFilter as CommandRequestListFilter)
      : undefined;
    const origin = rawOrigin && ALLOWED_ORIGINS.has(rawOrigin as CommandOrigin)
      ? (rawOrigin as CommandOrigin)
      : undefined;
    const page = filter || origin
      ? await listCommandRequestPage(ctx.session, cursor, undefined, { filter, origin })
      : await listCommandRequestPage(ctx.session, cursor);
    return NextResponse.json(page);
  });
}

export async function POST(request: Request) {
  return withApiRoute(
    request,
    { permission: "command:create", optionalTokenPermissions: ["command:execute"], rateLimit: COMMAND_LIMIT, bodySchema: submitCommandRequestBodySchema },
    async ({ session, body }) => {
      const parsed = createCommandSchema.parse({
        ...body,
        requesterId: session.userId,
        submissionMode: body.submissionMode ?? "user",
      });
      const executesWithoutApproval =
        parsed.approvalRequired === false ||
        (parsed.approvalRequired === undefined && parsed.submissionMode === "user");
      if (executesWithoutApproval && !sessionHasPermission(session, "command:execute")) {
        throw new ForbiddenError(
          apiCopy("apiCopy.command.execute.permission.is.required.for.submissions.that.bypa.123f619f"),
        );
      }
      const command = await createCommandRequest(parsed, session, "api");
      await auditUserAction(session.userId, "command.submit", {
        commandRequestId: command.id,
        // A title that repeats the command (an API client's first-line default) is not copied: the command is kept
        // below, and a reader who may not read it sees neither (redactHiddenCommandTitles).
        ...(isCommandDerivedTitle(command.title, command.command) ? { titleHidden: true } : { title: command.title }),
        status: command.status,
        // Who ran what, where, on the record's own line: the risk, the servers by name, the command's start masked
        // like its output.
        riskLevel: command.riskLevel,
        serverNames: await auditTargetNames(parsed.serverIds),
        command: commandExcerpt(maskSecretsOnly(command.command) ?? ""),
        targetCount: parsed.serverIds.length,
        requiresApproval: Boolean(command.requiresApproval),
        submissionMode: parsed.submissionMode,
      }, commandRecordSeverity(command.riskLevel), session.currentTeamId);
      const {
        id,
        title,
        reason,
        status,
        requesterId,
        initiatedByType,
        origin,
        riskLevel,
        riskReasons,
        decisionSource,
        canaryFirst,
        maxConcurrency,
        stopOnFailure,
        haltReason,
        haltedAt,
        createdAt,
        updatedAt,
        targets,
        requiresApproval,
      } = command;
      return jsonResponse({ command: {
        id, title, command: command.command, reason, status, requesterId, initiatedByType,
        origin, riskLevel, riskReasons, decisionSource,
        canaryFirst, maxConcurrency, stopOnFailure, haltReason, haltedAt,
        createdAt, updatedAt, targets, requiresApproval,
      } }, { status: 201 });
    },
  );
}

export async function PATCH(request: Request) {
  return withApiRoute(
    request,
    // A submitter withdraws their own pending request; cancelCommandRequest decides what each may stop.
    { permissions: ["command:execute", "command:create"], optionalTokenPermissions: ["command:approve"], rateLimit: COMMAND_LIMIT, bodySchema: cancelCommandRequestBodySchema },
    async ({ session, body }) => {
      const commandRequestId = body.commandRequestId ?? body.id!;
      const command = await cancelCommandRequest({
        commandRequestId,
        actorId: session.userId,
        reason: body.reason,
        session: session,
      });
      await auditUserAction(session.userId, "command.cancel", {
        commandRequestId: command.id,
        status: command.status,
      }, undefined, session.currentTeamId);
      return jsonResponse({ command });
    },
  );
}
