/**
 * Public submissions from the command box, services, REST and MCP use one schema, decision and audit record.
 */
import type { z } from "zod";
import { commandRecordSeverity } from "@/lib/audit/command-record";
import { auditUserAction } from "@/lib/auth/audit-log";
import { sessionHasPermission } from "@/lib/auth/authorization";
import { tokenAuditDetail, verifiedBearerToken } from "@/lib/auth/bearer-token";
import type { SessionPayload } from "@/lib/auth/session";
import { ForbiddenError, ValidationError } from "@/lib/errors";
import { zodIssueDetails } from "@/lib/http/parse-search-params";
import { apiCopy } from "@/lib/i18n/api-copy";
import { createCommandRequest } from "./service";
import { createCommandSchema } from "./schema";
import { commandSubmissionDetail } from "./submission-record";

export type PersonCommandInput = Omit<z.input<typeof createCommandSchema>, "requesterId" | "submissionMode"> & {
  submissionMode?: "user" | "assistant";
};

export async function submitPersonCommand(session: SessionPayload, input: PersonCommandInput) {
  const token = verifiedBearerToken(session);
  const result = createCommandSchema.safeParse({
    ...input, requesterId: session.userId, submissionMode: token ? "user" : input.submissionMode ?? "user",
  });
  if (!result.success) throw new ValidationError(zodIssueDetails(result.error).summary);
  const parsed = result.data;
  const executesWithoutApproval =
    parsed.approvalRequired === false ||
    (parsed.approvalRequired === undefined && parsed.submissionMode === "user");
  if (!token && executesWithoutApproval && !sessionHasPermission(session, "command:execute")) {
    throw new ForbiddenError(
      apiCopy("apiCopy.command.execute.permission.is.required.for.submissions.that.bypa.123f619f"),
    );
  }
  const command = await createCommandRequest(parsed, session, "api");
  if (command.replayed) return command;
  await auditUserAction(session.userId, "command.submit", {
    ...await commandSubmissionDetail(command, parsed.serverIds, parsed.submissionMode), ...tokenAuditDetail(session),
  }, commandRecordSeverity(command.riskLevel), command.teamId ?? session.currentTeamId);
  return command;
}
