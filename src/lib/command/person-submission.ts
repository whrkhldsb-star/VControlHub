/**
 * A command a person files from a page: the command box (`POST /api/commands`) and the services page. One path, so
 * the permission it takes, the request it makes and its `command.submit` record are the same wherever it was typed.
 */
import type { z } from "zod";
import { commandRecordSeverity } from "@/lib/audit/command-record";
import { auditUserAction } from "@/lib/auth/audit-log";
import { sessionHasPermission } from "@/lib/auth/authorization";
import type { SessionPayload } from "@/lib/auth/session";
import { ForbiddenError } from "@/lib/errors";
import { apiCopy } from "@/lib/i18n/api-copy";
import { createCommandRequest } from "./service";
import { createCommandSchema } from "./schema";
import { commandSubmissionDetail } from "./submission-record";

export type PersonCommandInput = Omit<z.input<typeof createCommandSchema>, "requesterId" | "submissionMode"> & {
  submissionMode?: "user" | "assistant";
};

export async function submitPersonCommand(session: SessionPayload, input: PersonCommandInput) {
  const parsed = createCommandSchema.parse({ ...input, requesterId: session.userId, submissionMode: input.submissionMode ?? "user" });
  const executesWithoutApproval =
    parsed.approvalRequired === false ||
    (parsed.approvalRequired === undefined && parsed.submissionMode === "user");
  if (executesWithoutApproval && !sessionHasPermission(session, "command:execute")) {
    throw new ForbiddenError(
      apiCopy("apiCopy.command.execute.permission.is.required.for.submissions.that.bypa.123f619f"),
    );
  }
  const command = await createCommandRequest(parsed, session, "api");
  await auditUserAction(session.userId, "command.submit", await commandSubmissionDetail(command, parsed.serverIds, parsed.submissionMode),
    commandRecordSeverity(command.riskLevel), command.teamId ?? session.currentTeamId);
  return command;
}
