import { revalidatePath } from "next/cache";
import { z, ZodError } from "zod";
import { isAppError, ValidationError } from "@/lib/errors";
import { apiCatch, apiError } from "@/lib/http/api-error";
import { getErrorMessage } from "@/lib/http/error-message";
import { apiCopy } from "@/lib/i18n/api-copy";
import { SshHostKeyApprovalRequiredError } from "@/lib/ssh/host-key";
import { jsonResponse } from "@/lib/http/json-response";

export type ServerContext = { params: Promise<{ id: string }> };

const idSchema = z.string().trim().min(1).max(128);

export async function serverIdFrom(context: ServerContext) {
  const parsed = idSchema.safeParse((await context.params).id);
  if (!parsed.success) throw new ValidationError(apiCopy("apiCopy.operation.failed.4e1af7c7"));
  return parsed.data;
}

export function refreshProfiles(includeFiles = true) {
  revalidatePath("/");
  revalidatePath("/servers");
  if (includeFiles) {
    revalidatePath("/storage");
    revalidatePath("/files");
  }
}

export function profileFailure(error: unknown, fallback: string, probe = false) {
  if (error instanceof SshHostKeyApprovalRequiredError) {
    const fingerprints = {
      hostKeySha256: error.hostKeySha256,
      ...(error.previousHostKeySha256 ? { previousHostKeySha256: error.previousHostKeySha256 } : {}),
    };
    // Probing is the first step of re-verification. Other forms also show why they stopped.
    if (probe) return jsonResponse(fingerprints);
    return apiError({ status: 409, code: "CONFLICT", message: error.message, details: fingerprints });
  }
  // The guard's bare CONFLICT means that another tab changed customer. A duplicate profile also
  // returns 409, and the form must show the service's explanation in that case.
  if (isAppError(error) && error.code === "CONFLICT") {
    return apiError({ code: error.code, status: error.status, message: error.message, details: error.details ?? { scopeConflict: false } });
  }
  if (error instanceof ZodError) return apiError(400, getErrorMessage(error, fallback), "VALIDATION_FAILED");
  return apiCatch(error, 500, fallback);
}
