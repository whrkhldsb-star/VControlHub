/**
 * Where a request came from, as the account's list of signed-in devices keeps it: the client address (through
 * the trusted-proxy rule of `getClientIp`) and the browser's User-Agent. Next-facing: the guards that verify a
 * session cookie for a page or an API route pass it to `verifySessionToken`.
 */
import { headers } from "next/headers";

import { getClientIp } from "@/lib/rate-limit";
import type { SessionSeenFrom } from "./session-use";

export function requestSeenFrom(request: Pick<Request, "headers">): SessionSeenFrom {
  const ip = getClientIp(request);
  return { ip: ip === "unknown" ? null : ip, userAgent: request.headers.get("user-agent") };
}

/** The same for the request being handled or rendered; undefined outside one. */
export async function currentRequestSeenFrom(): Promise<SessionSeenFrom | undefined> {
  try {
    return requestSeenFrom({ headers: await headers() });
  } catch {
    return undefined;
  }
}
