import { z } from "zod";

import { withApiRoute } from "@/lib/auth/api-guard";
import { NOTIFICATION_TEST_KEYS, type NotificationTestChannel } from "@/lib/settings/channel-values";
import { testNotificationChannel } from "@/lib/settings/service";
import { jsonResponse } from "@/lib/http/json-response";

export const dynamic = "force-dynamic";

/** A test sends real mail or chat messages: a handful a minute is plenty to try a fix. */
const CHANNEL_TEST_LIMIT = { maxRequests: 6, windowMs: 60_000 };

const testChannelSchema = z.object({
  channel: z.enum(Object.keys(NOTIFICATION_TEST_KEYS) as NotificationTestChannel[]),
  /** The section's fields as they stand on the page, saved or not ("***" keeps a stored secret). */
  values: z.record(z.string(), z.string().max(4096)).default({}),
}).strict();

/**
 * Send a test message through one channel with the values on the settings page, so a wrong host, login, sender, key
 * or recipient is found before the first real alert. Nothing is saved; the answer says who got
 * the message and why anyone did not.
 */
export async function POST(request: Request) {
  return withApiRoute(
    request,
    { permission: "user:manage", rateLimit: CHANNEL_TEST_LIMIT, bodySchema: testChannelSchema },
    async ({ session, body }) => {
      const allowed = new Set<string>(NOTIFICATION_TEST_KEYS[body.channel]);
      const values = Object.fromEntries(Object.entries(body.values).filter(([key]) => allowed.has(key)));
      return jsonResponse(await testNotificationChannel(body.channel, values, { username: session.username }));
    },
  );
}
