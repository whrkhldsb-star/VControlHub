/**
 * GET  /api/servers/[id]/services — the server's services, read directly (no command request).
 * POST /api/servers/[id]/services — restart, start, stop or (no longer) start with the system: filed as a command.
 */
import { z } from "zod";
import { withApiRoute } from "@/lib/auth/api-guard";
import { GENERAL_WRITE_LIMIT, REMOTE_ACTION_LIMIT } from "@/lib/http/rate-limit-presets";
import { jsonResponse } from "@/lib/http/json-response";
import { apiCopy } from "@/lib/i18n/api-copy";
import { fileServiceAction, listServerServices, SERVICE_ACTIONS } from "@/lib/server-services";

export const dynamic = "force-dynamic";

const serviceActionSchema = z.object({
  action: z.enum(SERVICE_ACTIONS),
  name: z.string().trim().min(1).max(256),
  // The answer to a 409 with `requiresConfirmation`: the person saw that this change is severe.
  acknowledgeRisk: z.boolean().optional(),
});

export async function GET(request: Request, { params }: { params: Promise<{ id: string }> }) {
  return withApiRoute(
    request,
    // Each read runs a program on the server: a tighter bucket than an ordinary read.
    { permission: "server:read", rateLimit: GENERAL_WRITE_LIMIT, errorMessage: apiCopy("apiCopy.services.list.failed") },
    async ({ session }) => {
      const { id } = await params;
      return jsonResponse(await listServerServices(session, id));
    },
  );
}

export async function POST(request: Request, { params }: { params: Promise<{ id: string }> }) {
  return withApiRoute(
    request,
    // What filing a command takes; running it without approval also takes command:execute (submitPersonCommand).
    {
      permission: "command:create", optionalTokenPermissions: ["command:execute"], rateLimit: REMOTE_ACTION_LIMIT,
      bodySchema: serviceActionSchema, errorMessage: apiCopy("apiCopy.services.action.failed"),
    },
    async ({ session, body }) => {
      const { id } = await params;
      return jsonResponse(await fileServiceAction(session, id, body), { status: 201 });
    },
  );
}
