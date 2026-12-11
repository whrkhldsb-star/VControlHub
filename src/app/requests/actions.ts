"use server";

import { revalidatePath } from "next/cache";

import { requirePermission } from "@/lib/auth/authorization";
import { auditUserAction } from "@/lib/audit/service";
import { listRequestsRequiringIndividualReview, reviewCommandRequest } from "@/lib/command/service";
import { getServerLocale, t } from "@/lib/i18n/translations";
import { apiCopy } from "@/lib/i18n/api-copy";
import { getErrorMessage } from "@/lib/http/error-message";
import { withServerActionLocale } from "@/lib/i18n/server-locale";
import { ForbiddenError } from "@/lib/errors";

export type ReviewActionState = {
  accessDenied?: true;
  error?: string;
  success?: string;
};

export type BatchReviewActionState = ReviewActionState & {
  /** Per-id outcome map for fine-grained UI feedback (id → "ok" | error msg). */
  results?: Record<string, "ok" | string>;
};

async function requireReviewer() {
  try {
    return await requirePermission("command:approve");
  } catch (error) {
    if (error instanceof ForbiddenError) return null;
    throw error; // Sign-in redirects and unexpected auth failures keep their original behavior.
  }
}

export async function reviewCommandAction(_prevState: ReviewActionState | null, formData: FormData): Promise<ReviewActionState> {
  return withServerActionLocale(() => reviewCommandActionImpl(_prevState, formData));
}

async function reviewCommandActionImpl(_prevState: ReviewActionState | null, formData: FormData) {
  const session = await requireReviewer();
  const locale = await getServerLocale();
  const tr = (key: string, vars?: Record<string, string | number>) => t(key, locale, vars);
  if (!session) return { accessDenied: true, error: tr("requestsPage.action.accessDenied") } as const;

  try {
    // An absent decision used to count as approval: a form submitted some other way (Enter in a text box takes the
    // first submit button's value, and so does anything that omits the field) approved commands that run on servers.
    const decision = String(formData.get("decision") ?? "");
    if (decision !== "approve" && decision !== "reject") {
      return { error: tr("requestsPage.action.decisionMissing") } satisfies ReviewActionState;
    }
    const approved = decision === "approve";
    const commandRequestId = String(formData.get("commandRequestId") ?? "");
    const comment = String(formData.get("comment") ?? "");
    const acknowledgeCritical = formData.get("acknowledgeCritical") === "true";

    await reviewCommandRequest(
      {
        commandRequestId,
        approverId: session.userId,
        approved,
        comment,
        // One checkbox, one statement: the reviewer acknowledged what makes this request dangerous (a protected
        // configuration file, a denylisted or critical-risk command). The service decides whether it was needed.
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

    revalidatePath("/");
    revalidatePath("/servers");
    revalidatePath("/requests");

    return {
      success: approved ? tr("requestsPage.action.approved") : tr("requestsPage.action.rejected"),
    } satisfies ReviewActionState;
  } catch (error) {
    return { error: getErrorMessage(error, tr("requestsPage.action.reviewFailed")) } satisfies ReviewActionState;
  }
}

/**
 * Batch approve / reject multiple command requests in one server action.
 *
 * FormData shape:
 *   - decision: "approve" | "reject"
 *   - comment: optional shared comment applied to every reviewed request
 *   - commandRequestId: repeated field — one entry per selected request
 *
 * Strategy: per-request try/catch so a single failure (e.g. race condition
 * where another reviewer already actioned the request) doesn't block the
 * rest. Returns a per-id result map plus an aggregate summary string.
 *
 * Performance: sequential await loop on purpose — the underlying service
 * touches Prisma + execution-queue writes that aren't safe to parallelize
 * yet. Batch size is bounded by the UI selection (one page of pending).
 */
export async function batchReviewCommandAction(
  _prevState: BatchReviewActionState | null,
  formData: FormData,
): Promise<BatchReviewActionState> {
  return withServerActionLocale(() => batchReviewCommandActionImpl(_prevState, formData));
}

async function batchReviewCommandActionImpl(
  _prevState: BatchReviewActionState | null,
  formData: FormData,
): Promise<BatchReviewActionState> {
  const session = await requireReviewer();
  const locale = await getServerLocale();
  const tr = (key: string, vars?: Record<string, string | number>) => t(key, locale, vars);
  if (!session) return { accessDenied: true, error: tr("requestsPage.action.accessDenied") };

  const decision = String(formData.get("decision") ?? "");
  if (decision !== "approve" && decision !== "reject") {
    return { error: tr("requestsPage.action.decisionMissing") } satisfies BatchReviewActionState;
  }
  const approved = decision === "approve";
  const comment = String(formData.get("comment") ?? "");
  const rawIds = formData.getAll("commandRequestId");
  const ids = Array.from(
    new Set(rawIds.map((v) => String(v ?? "").trim()).filter((s) => s.length > 0)),
  );

  if (ids.length === 0) {
    return { error: tr("requestsPage.batch.errorNoSelection") } satisfies BatchReviewActionState;
  }
  if (ids.length > 100) {
    return { error: apiCopy("apiCopy.request.body.too.large.c49c1143") } satisfies BatchReviewActionState;
  }

  const results: Record<string, "ok" | string> = {};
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

  revalidatePath("/");
  revalidatePath("/servers");
  revalidatePath("/requests");

  const verb = approved ? tr("requestsPage.batch.verbApprove") : tr("requestsPage.batch.verbReject");
  if (individualOnly.size > 0 && okCount === 0 && failCount === individualOnly.size) {
    // Nothing failed: everything selected simply has to be opened and acknowledged on its own card.
    return {
      error: tr("requestsPage.batch.errorIndividualOnly", { count: individualOnly.size }),
      results,
    } satisfies BatchReviewActionState;
  }
  if (failCount === 0) {
    return {
      success: tr("requestsPage.batch.successAll", { verb, count: okCount }),
      results,
    } satisfies BatchReviewActionState;
  }
  if (okCount === 0) {
    return {
      error: tr("requestsPage.batch.errorAllFailed", { verb, count: failCount }),
      results,
    } satisfies BatchReviewActionState;
  }
  return {
    success: tr("requestsPage.batch.successPartial", { verb, okCount, failCount }),
    results,
  } satisfies BatchReviewActionState;
}
