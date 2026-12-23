import { findStorageDriverCapabilities } from "@/lib/storage/drivers/capabilities";
import { sessionHasPermission } from "@/lib/auth/authorization";
import { apiCopy } from "@/lib/i18n/api-copy";

import { z } from "zod";

import { withApiRoute } from "@/lib/auth/api-guard";
import { parseSearchParams } from "@/lib/http/parse-search-params";
import { auditUserAction } from "@/lib/auth/audit-log";
import { GENERAL_WRITE_LIMIT } from "@/lib/http/rate-limit-presets";
import { t } from "@/lib/i18n/service-translations";
import { createStorageNodeSchema } from "@/lib/storage/schema";
import { createStorageNode, listStorageNodes } from "@/lib/storage/service";
import { nodeFailure, refreshStorage } from "./node-mutation";
import { jsonResponse } from "@/lib/http/json-response";

export const dynamic = "force-dynamic";

const driverFilterSchema = z
  .object({
    driver: z
      .string()
      .trim()
      .transform((value) => value.toUpperCase())
      .pipe(z.enum(["", "LOCAL", "SFTP"]))
      .optional(),
    cursor: z.string().min(1).max(128).optional(),
    id: z.string().min(1).max(128).optional(),
    limit: z.coerce.number().int().min(1).max(500).default(500),
  });

export async function GET(request: Request) {
  const operation = new URL(request.url).searchParams.get("operation") === "write" ? "write" : "read";
  const guard = operation === "write" ? { permission: "storage:write" as const } : { permission: "storage:read" as const };
  return withApiRoute(
    request,
    { ...guard, optionalTokenPermissions: ["storage:manage-node"], errorMessage: apiCopy("apiCopy.failed.to.read.storage.node.c8b339ff") },
    async ({ session }) => {
      const { driver: driverFilter, cursor, id, limit } = parseSearchParams(request, driverFilterSchema);

      const page = await listStorageNodes(session, operation, { compact: true, id, after: cursor, driver: driverFilter || undefined, take: limit + 1, picker: true });
      const storageNodes = page.slice(0, limit);
      const manage = sessionHasPermission(session, "storage:manage-node");
      const nodes = storageNodes
        .filter((node) => !driverFilter || node.driver === driverFilter)
        .filter((node) =>
          findStorageDriverCapabilities(node.driver)?.serverBinding !== "ssh" || Boolean(node.serverId || node.server || node.host),
        )
        .map((node) => ({
          id: node.id,
          name: node.name,
          driver: node.driver,
          ...(manage ? { basePath: node.basePath } : {}),
          ...(manage && findStorageDriverCapabilities(node.driver)?.serverBinding === "ssh"
            ? {
                serverId: node.serverId ?? null,
                serverName: node.server?.name ?? null,
              }
            : {}),
        }));

      return jsonResponse({ nodes, ...(page.length > limit ? { nextCursor: storageNodes.at(-1)!.id } : {}) });
    },
  );
}

// SSH credentials come from the bound server. Only WebDAV accepts its own credentials.
const newNode = createStorageNodeSchema.safeExtend({ password: z.never().optional() });

export async function POST(request: Request) {
  return withApiRoute(request, {
    permission: "storage:manage-node",
    enforceExpectedTeam: true,
    rateLimit: GENERAL_WRITE_LIMIT,
    bodySchema: newNode,
    errorMessage: apiCopy("apiCopy.operation.failed.4e1af7c7"),
  }, async ({ session, body }) => {
    try {
      const node = await createStorageNode(body, session);
      await auditUserAction(session.userId, "storage.node.create", {
        storageNodeId: node.id, name: node.name, driver: node.driver,
      }, undefined, node.teamId ?? session.currentTeamId);
      refreshStorage();
      return jsonResponse({ success: t("storagePage.action.createNodeSuccess") }, { status: 201 });
    } catch (error) {
      return nodeFailure(error, t("storagePage.action.createNodeFailed"));
    }
  });
}
