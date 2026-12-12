import { revalidatePath } from "next/cache";
import { z } from "zod";

import { ValidationError } from "@/lib/errors";
import { apiCatch } from "@/lib/http/api-error";
import { getErrorMessage } from "@/lib/http/error-message";
import { t } from "@/lib/i18n/service-translations";

export type NodeContext = { params: Promise<{ id: string }> };

const nodeId = z.string().trim().min(1).max(128);

export async function storageNodeId(context: NodeContext) {
  const parsed = nodeId.safeParse((await context.params).id);
  if (!parsed.success) throw new ValidationError(t("storagePage.action.missingNodeParam"));
  return parsed.data;
}

export function refreshStorage() {
  revalidatePath("/");
  revalidatePath("/servers");
  revalidatePath("/storage");
  revalidatePath("/files");
}

export function nodeFailure(error: unknown, fallback: string) {
  if (error instanceof z.ZodError) {
    return apiCatch(new ValidationError(getErrorMessage(error, fallback)));
  }
  return apiCatch(error, 500, fallback);
}
