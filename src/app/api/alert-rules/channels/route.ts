import { z } from "zod";
import { addChannelToPlatformRules, platformRuleChannels } from "@/lib/alert/rule-channels";
import { withApiRoute } from "@/lib/auth/api-guard";
import { auditUserAction } from "@/lib/auth/audit-log";
import { jsonResponse } from "@/lib/http/json-response";
import { GENERAL_WRITE_LIMIT } from "@/lib/http/rate-limit-presets";
import { apiCopy } from "@/lib/i18n/api-copy";
import { PLATFORM_CHANNELS } from "@/lib/notification/channel-names";

/** How many of the rules that tell the administrators send to each channel that is set up. */
export async function GET(request: Request) {
  return withApiRoute(request, { permission: "notification:manage" }, async ({ session }) => jsonResponse({ channels: await platformRuleChannels(session) }));
}

/** Adds a channel to each of those rules that lacks it; each changed rule has its own audit entry, as when it is edited. */
export async function POST(request: Request) {
  return withApiRoute(
    request,
    {
      permission: "notification:manage",
      rateLimit: GENERAL_WRITE_LIMIT,
      bodySchema: z.object({ channel: z.enum(PLATFORM_CHANNELS) }).strict(),
      errorMessage: apiCopy("apiCopy.alert.channel.add.failed"),
    },
    async ({ session, body }) => {
      const changed = await addChannelToPlatformRules(body.channel, session);
      for (const rule of changed) {
        await auditUserAction(session.userId, "alert_rule.update", {
          ruleId: rule.id, name: rule.name, metric: rule.metric, notifyChannels: rule.notifyChannels, addedChannel: body.channel,
        }, undefined, rule.teamId);
      }
      return jsonResponse({ changed: changed.length });
    },
  );
}
