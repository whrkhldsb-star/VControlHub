import type { Prisma } from "@prisma/client";
import { assertReviewedEndpoints, parseEndpointFingerprints } from "@/lib/command";

export {
  HOSTED_ENDPOINT_SELECT,
  hostedEndpointChangedError,
  hostedEndpointFingerprint,
  hostedEndpointMatches,
  type HostedEndpointRow,
} from "@/lib/command";

/** Params key holding one fingerprint per ordered target (parallel to the card's targets). */
export const TARGET_ENDPOINTS_PARAM = "targetEndpointFingerprints";

/** The ordered targets a card's command runs on (multi-target `serverIds`, else its bound server). */
export function frozenCommandTargets(serverId: string | null, params: Record<string, unknown>): string[] {
  if (Array.isArray(params.serverIds)) return params.serverIds.filter((id): id is string => typeof id === "string" && id.length > 0);
  return serverId ? [serverId] : [];
}

export function frozenEndpointFingerprints(params: Record<string, unknown>): string[] | null {
  return parseEndpointFingerprints(params[TARGET_ENDPOINTS_PARAM]);
}

/** Verify exactly the ordered targets and fingerprints frozen in this card's params. */
export async function assertFrozenHostedEndpoints(
  tx: Prisma.TransactionClient,
  serverId: string | null,
  params: Record<string, unknown>,
): Promise<void> {
  await assertReviewedEndpoints(tx, frozenCommandTargets(serverId, params), frozenEndpointFingerprints(params));
}
