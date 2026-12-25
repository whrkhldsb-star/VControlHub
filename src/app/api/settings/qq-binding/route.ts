import { z } from "zod";

import { withApiRoute } from "@/lib/auth/api-guard";
import { jsonResponse } from "@/lib/http/json-response";
import { linkQqAccount } from "@/lib/settings/qq-binding";

export const dynamic = "force-dynamic";

/** Each request holds a connection to QQ for up to a minute, and the page sends one after the other. */
const QQ_BINDING_LIMIT = { maxRequests: 10, windowMs: 60_000 };

const bindingSchema = z.object({
  appId: z.string().trim().regex(/^\d{1,20}$/),
  /** "***" is the stored secret. */
  appSecret: z.string().min(1).max(512),
  /** The number the page shows and its reader sends the bot. */
  code: z.string().regex(/^\d{6}$/),
}).strict();

/**
 * Waits up to a minute for a QQ message to the bot that holds the page's code, and answers with its sender's openid, or
 * null when none came. Nothing is saved: the page fills in the field.
 */
export async function POST(request: Request) {
  return withApiRoute(
    request,
    { permission: "user:manage", rateLimit: QQ_BINDING_LIMIT, bodySchema: bindingSchema },
    async ({ body }) => jsonResponse({ openId: await linkQqAccount(body, request.signal) }),
  );
}
