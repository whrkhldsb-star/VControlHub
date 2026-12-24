import { z } from "zod";
import { ValidationError } from "@/lib/errors";
import { apiError } from "@/lib/http/api-error";
import { apiCopy } from "@/lib/i18n/api-copy";
import { jsonResponse } from "@/lib/http/json-response";

export type EntryContext = { params: Promise<{ id: string }> };
const entryId = z.string().trim().min(1).max(128);

export async function entryIdFrom(context: EntryContext) {
  const parsed = entryId.safeParse((await context.params).id);
  if (!parsed.success) throw new ValidationError(apiCopy("apiCopy.files.op.failed"));
  return parsed.data;
}

export function fileResponse(result: object) {
  if (!("error" in result) || typeof result.error !== "string") return jsonResponse(result);
  const { error, ...details } = result;
  const conflict = ("needsReconcile" in result && result.needsReconcile)
    || ("conflict" in result && result.conflict)
    || ("busy" in result && result.busy);
  return apiError({
    status: conflict ? 409 : 400,
    code: conflict ? "CONFLICT" : "VALIDATION_FAILED",
    message: error,
    details,
  });
}
