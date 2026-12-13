import { revalidatePath } from "next/cache";
import { z } from "zod";

import { auditUserAction } from "@/lib/auth/audit-log";
import { withApiRoute } from "@/lib/auth/api-guard";
import type { SessionPayload } from "@/lib/auth/session";
import { listRequestsRequiringIndividualReview, reviewCommandRequest } from "@/lib/command/service";
import { apiError } from "@/lib/http/api-error";
import { getErrorMessage } from "@/lib/http/error-message";
import { GENERAL_WRITE_LIMIT } from "@/lib/http/rate-limit-presets";
import { apiCopy } from "@/lib/i18n/api-copy";
import { serverT } from "@/lib/i18n/server-locale";
import type { TFn } from "@/lib/i18n/translations";
import { jsonResponse } from "@/lib/http/json-response";

const reviewFields = {
  decision: z.string().optional(),
  comment: z.string().default(""),
};
const reviewInput = z.union([
  z.strictObject({
    ...reviewFields,
    commandRequestId: z.string().trim().min(1).max(128),
    acknowledgeCritical: z.boolean().optional(),
  }),
  z.strictObject({
    ...reviewFields,
    commandRequestIds: z.array(z.string().trim().max(128)),
  }),
]);

function refreshReviews() {
  revalidatePath("/");
  revalidatePath("/servers");
  revalidatePath("/requests");
}

export async function POST(request: Request) {
  return withApiRoute(request, {
    permission: "command:approve",
    enforceExpectedTeam: true,
    rateLimit: GENERAL_WRITE_LIMIT,
    bodySchema: reviewInput,
    errorMessage: apiCopy("apiCopy.operation.failed.4e1af7c7"),
  }, async ({ session, body }) => {
    const tr = await serverT();
    const { decision, comment } = body;
    // Submitting a comment alone must never approve a command.
    if (decision !== "approve" && decision !== "reject") {
      return apiError(400, tr("requestsPage.action.decisionMissing"), "VALIDATION_FAILED");
    }
    const approved = decision === "approve";
    if ("commandRequestIds" in body) {
      const ids = [...new Set(body.commandRequestIds.filter(Boolean))];
      if (!ids.length) return apiError(400, tr("requestsPage.batch.errorNoSelection"), "VALIDATION_FAILED");
      if (ids.length > 100) return apiError(400, apiCopy("apiCopy.request.body.too.large.c49c1143"), "VALIDATION_FAILED");
      return reviewBatch(session, ids, approved, comment, tr);
    }

    const { commandRequestId, acknowledgeCritical } = body;
    await reviewCommandRequest(
      {
        commandRequestId, approverId: session.userId, approved, comment,
        ...(acknowledgeCritical ? { acknowledgeCritical: true, acknowledgeRisk: true } : {}),
      },
      session,
    );
    await auditUserAction(
      session.userId,
      approved ? "command.approve" : "command.reject",
      { commandRequestId, comment: comment || null, ...(approved && acknowledgeCritical ? { riskAcknowledged: true } : {}) },
      undefined,
      session.currentTeamId,
    );
    refreshReviews();
    return jsonResponse({ success: tr(approved ? "requestsPage.action.approved" : "requestsPage.action.rejected") });
  });
}

// Review sequentially. Each request owns its queue writes and can fail independently.
async function reviewBatch(session: SessionPayload, ids: string[], approved: boolean, comment: string, tr: TFn) {
  const results: Record<string, "ok" | string> = Object.create(null);
  let okCount = 0;
  let failCount = 0;

  // Critical-risk, denylisted and protected-configuration requests are approved one at a time, each with its own
  // acknowledgement: a batch approves none of them, and says which it left. Rejecting them in a batch is harmless.
  const individualOnly = approved ? await listRequestsRequiringIndividualReview(ids, session) : new Set<string>();

  for (const commandRequestId of ids) {
    if (individualOnly.has(commandRequestId)) {
      results[commandRequestId] = tr("requestsPage.batch.requiresIndividualReview", { id: commandRequestId });
      failCount++;
      continue;
    }
    try {
      await reviewCommandRequest(
        {
          commandRequestId,
          approverId: session.userId,
          approved,
          comment,
        },
        session,
      );
      await auditUserAction(
        session.userId,
        approved ? "command.approve" : "command.reject",
        { commandRequestId, comment: comment || null, batch: true },
        undefined,
        session.currentTeamId,
      );
      results[commandRequestId] = "ok";
      okCount++;
    } catch (error) {
      results[commandRequestId] = getErrorMessage(error, tr("requestsPage.batch.errorReviewFailed"));
      failCount++;
    }
  }

  refreshReviews();

  const verb = approved ? tr("requestsPage.batch.verbApprove") : tr("requestsPage.batch.verbReject");
  if (individualOnly.size > 0 && okCount === 0 && failCount === individualOnly.size) {
    // Nothing failed: everything selected simply has to be opened and acknowledged on its own card.
    return jsonResponse({
      error: tr("requestsPage.batch.errorIndividualOnly", { count: individualOnly.size }),
      results,
    });
  }
  if (failCount === 0) {
    return jsonResponse({
      success: tr("requestsPage.batch.successAll", { verb, count: okCount }),
      results,
    });
  }
  if (okCount === 0) {
    return jsonResponse({
      error: tr("requestsPage.batch.errorAllFailed", { verb, count: failCount }),
      results,
    });
  }
  return jsonResponse({
    success: tr("requestsPage.batch.successPartial", { verb, okCount, failCount }),
    results,
  });
}
