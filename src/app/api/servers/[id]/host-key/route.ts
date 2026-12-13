import { z } from "zod";
import { withApiRoute } from "@/lib/auth/api-guard";
import { GENERAL_WRITE_LIMIT } from "@/lib/http/rate-limit-presets";
import { apiCopy } from "@/lib/i18n/api-copy";
import { serverT } from "@/lib/i18n/server-locale";
import { reverifyServerHostKey } from "@/lib/server/host-key-reverify";
import { profileFailure, refreshProfiles, serverIdFrom, type ServerContext } from "../../mutation";
import { jsonResponse } from "@/lib/http/json-response";

export async function POST(request: Request, context: ServerContext) {
  return withApiRoute(request, {
    permission: "server:write",
    enforceExpectedTeam: true,
    rateLimit: GENERAL_WRITE_LIMIT,
    bodySchema: z.object({ approvedHostKeySha256: z.string().optional(), confirmHostKey: z.boolean().default(false) }),
    errorMessage: apiCopy("apiCopy.operation.failed.4e1af7c7"),
  }, async ({ session, body }) => {
    const tr = await serverT();
    const serverId = await serverIdFrom(context);
    try {
      // A fingerprint sent without the explicit checkbox is only a probe.
      const approved = body.confirmHostKey ? body.approvedHostKeySha256 || undefined : undefined;
      const result = await reverifyServerHostKey(serverId, session, approved);
      if (!result.changed) {
        return jsonResponse({ success: tr("serversPage.hostKey.unchanged", { fingerprint: result.hostKeySha256 }) });
      }
      refreshProfiles();
      return jsonResponse({ success: tr("serversPage.hostKey.retrusted", { count: result.storageNodesUpdated }) });
    } catch (error) {
      return profileFailure(error, tr("serversPage.hostKey.failed"), true);
    }
  });
}
