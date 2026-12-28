/**
 * GET  /api/servers/[id]/windows-account — why Windows refuses the account this server's remote desktop signs in with.
 * POST /api/servers/[id]/windows-account — lift its lock: filed as a command.
 */
import { withApiRoute } from "@/lib/auth/api-guard";
import { GENERAL_WRITE_LIMIT, REMOTE_ACTION_LIMIT } from "@/lib/http/rate-limit-presets";
import { jsonResponse } from "@/lib/http/json-response";
import { apiCopy } from "@/lib/i18n/api-copy";
import { readWindowsAccount, unlockWindowsAccount } from "@/lib/rdp/windows-account";

export const dynamic = "force-dynamic";

export async function GET(request: Request, { params }: { params: Promise<{ id: string }> }) {
  return withApiRoute(
    request,
    // Asked by whoever may open the desktop. Each read runs a program on the server: a tighter bucket than an ordinary one.
    { permission: "server:ssh", rateLimit: GENERAL_WRITE_LIMIT, errorMessage: apiCopy("apiCopy.rdp.account.unread") },
    async ({ session }) => jsonResponse(await readWindowsAccount(session, (await params).id)),
  );
}

export async function POST(request: Request, { params }: { params: Promise<{ id: string }> }) {
  return withApiRoute(
    request,
    // What filing a command takes; running it without approval also takes command:execute (submitPersonCommand).
    { permission: "command:create", optionalTokenPermissions: ["command:execute"], rateLimit: REMOTE_ACTION_LIMIT, errorMessage: apiCopy("apiCopy.rdp.account.unlockFailed") },
    async ({ session }) => jsonResponse(await unlockWindowsAccount(session, (await params).id), { status: 201 }),
  );
}
