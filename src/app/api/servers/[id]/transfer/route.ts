import { z } from "zod";

import { withApiRoute } from "@/lib/auth/api-guard";
import { GENERAL_READ_LIMIT, GENERAL_WRITE_LIMIT } from "@/lib/http/rate-limit-presets";
import { previewServerTransfer, transferServerToCustomer } from "@/lib/server/transfer";
import { jsonResponse } from "@/lib/http/json-response";

export const dynamic = "force-dynamic";

const transferServerSchema = z.object({ teamId: z.string().trim().min(1).max(64), previousTeamId: z.string().nullable(), credentialsRotated: z.literal(true), fileAgentStopped: z.boolean().optional() });

/**
 * What would block moving the server now (a dry run: nothing changes). The transfer panel reads it when it
 * opens, so the blockers are listed with where to resolve them before anything is confirmed.
 */
export async function GET(request: Request, { params }: { params: Promise<{ id: string }> }) {
  return withApiRoute(
    request,
    { permission: "team:manage", rateLimit: GENERAL_READ_LIMIT },
    async ({ session }) => {
      const { id } = await params;
      return jsonResponse(await previewServerTransfer(id, session));
    },
  );
}

/** Move a server, with its storage and history, to another customer. */
export async function POST(request: Request, { params }: { params: Promise<{ id: string }> }) {
  return withApiRoute(
    request,
    { permission: "team:manage", rateLimit: GENERAL_WRITE_LIMIT, bodySchema: transferServerSchema },
    async ({ session, body }) => {
      const { id } = await params;
      return jsonResponse({ success: true, ...(await transferServerToCustomer(id, body.teamId, session, body)) });
    },
  );
}
