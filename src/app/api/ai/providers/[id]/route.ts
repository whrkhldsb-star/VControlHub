import { apiCopy } from "@/lib/i18n/api-copy";

import {
  deleteProvider,
  getProviderById,
  updateProvider,
} from "@/lib/ai/service";
import {
  PROVIDER_REQUEST_MAX_BODY_BYTES,
  updateProviderSchema,
} from "@/lib/ai/schema";
import { serializeProvider } from "@/lib/ai/service-serialize";
import { withApiRoute } from "@/lib/auth/api-guard";
import { GENERAL_WRITE_LIMIT } from "@/lib/http/rate-limit-presets";

import { NotFoundError } from "@/lib/errors";
import { auditUserAction } from "@/lib/auth/audit-log";
import { jsonResponse } from "@/lib/http/json-response";
export const dynamic = "force-dynamic";

export async function GET(
  request: Request,
  { params }: { params: Promise<{ id: string }> },
) {
  return withApiRoute(
    request,
    { permission: "ai:manage", errorStatus: 404, errorMessage: apiCopy("apiCopy.not.found.e3ebaa16") },
    async ({ session }) => {
      const { id } = await params;
      const provider = await getProviderById(id, session.userId);
      return jsonResponse({ provider: serializeProvider(provider) });
    },
  );
}

export async function PATCH(
  request: Request,
  { params }: { params: Promise<{ id: string }> },
) {
  return withApiRoute(
    request,
    {
      permission: "ai:manage",
      rateLimit: GENERAL_WRITE_LIMIT,
      errorStatus: 400,
      errorMessage: apiCopy("apiCopy.failed.to.update.8eb4917b"),
      bodySchema: updateProviderSchema,
      maxBodyBytes: PROVIDER_REQUEST_MAX_BODY_BYTES,
    },
    async ({ session, body }) => {
      const { id } = await params;

      const provider = await updateProvider(id, session.userId, body);
      if (!provider) throw new NotFoundError(apiCopy("apiCopy.provider.not.found.90c36c40"));
      await auditUserAction(session.userId, "ai.provider.update", { providerId: id }, undefined, session.roles?.includes("admin") ? null : session.currentTeamId);
      return jsonResponse({ provider: serializeProvider(provider) });
    },
  );
}

export async function DELETE(
  request: Request,
  { params }: { params: Promise<{ id: string }> },
) {
  return withApiRoute(
    request,
    {
      permission: "ai:manage",
      rateLimit: GENERAL_WRITE_LIMIT,
      errorStatus: 400,
      errorMessage: apiCopy("apiCopy.failed.to.delete.f625b14e"),
    },
    async ({ session }) => {
      const { id } = await params;
      await deleteProvider(id, session.userId);
      await auditUserAction(session.userId, "ai.provider.delete", { providerId: id }, undefined, session.roles?.includes("admin") ? null : session.currentTeamId);
      return jsonResponse({ ok: true });
    },
  );
}
