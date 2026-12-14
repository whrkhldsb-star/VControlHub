import { getRateLimitStore } from "@/lib/rate-limit/store";
import { createHash } from "node:crypto";
import { prisma } from "@/lib/db";
import { ForbiddenError, NotFoundError, ValidationError, BusinessError } from "@/lib/errors";
import { t } from "@/lib/i18n/service-translations";
import { serverUiT as browserT } from "@/lib/i18n/ui-catalogs.server";
import { currentCopyLocale } from "@/lib/i18n/api-copy";
import { decryptFeishuEventPayload, normalizeInboundTicket, verifyInboundSignature } from "./adapters";
import { inboundSigningSecret } from "./schema";
import { decryptCredentials, recordEvent, supportsInbound } from "./service-internals";
import { deliverInboundEvent } from "./inbound-delivery";
import type { ItsmEventRecord } from "./types";

/** security.rejected events per connection are throttled to one per this interval. */
const REJECTED_EVENT_INTERVAL_MS = 60_000;
const rejectedEventAt = new Map<string, number>();

/**
 * DingTalk signs only `timestamp + "\n" + secret` (body-independent), so a
 * captured `(timestamp, sign)` pair could otherwise be replayed with forged
 * payloads for the entire ±5-minute timestamp window. A timestamp 5 minutes
 * ahead of the hub clock stays valid for 10 minutes from receipt, so retain
 * each nonce past `timestamp + 5m` (+ 1m buffer, min 6m, max 12m).
 */
const DINGTALK_FRESH_WINDOW_MS = 5 * 60_000;
const DINGTALK_REPLAY_MIN_TTL_MS = 6 * 60_000;
const DINGTALK_REPLAY_MAX_TTL_MS = 12 * 60_000;
const DINGTALK_REPLAY_MAX_ENTRIES = 10_000;
const seenDingTalkSignatures = new Map<string, number>();

function computeDingTalkReplayTtlMs(timestamp: string, now: number): number {
  const parsedMs = Number(timestamp);
  if (!Number.isFinite(parsedMs)) return DINGTALK_REPLAY_MAX_TTL_MS;
  const remainingValidMs = Math.ceil(parsedMs + DINGTALK_FRESH_WINDOW_MS - now) + 60_000;
  return Math.max(DINGTALK_REPLAY_MIN_TTL_MS, Math.min(DINGTALK_REPLAY_MAX_TTL_MS, remainingValidMs));
}

function pruneExpiredDingTalkSignatures(now: number): void {
  for (const [key, expiresAt] of seenDingTalkSignatures) {
    if (expiresAt <= now) seenDingTalkSignatures.delete(key);
  }
}

async function claimDingTalkReplayNonce(
  connectionId: string,
  headers: { get(name: string): string | null } | null | undefined,
): Promise<{ ok: true } | { ok: false; error: string }> {
  const timestamp = (headers?.get("timestamp") ?? "").trim();
  const sign = (headers?.get("sign") ?? "").trim();
  if (!timestamp || !sign) return { ok: true };
  const digest = createHash("sha256").update(`${connectionId}\0${timestamp}\0${sign}`).digest("hex");
  const now = Date.now();
  const ttlMs = computeDingTalkReplayTtlMs(timestamp, now);
  const existingExpiry = seenDingTalkSignatures.get(digest);
  if (existingExpiry !== undefined && existingExpiry > now) {
    return { ok: false, error: "DingTalk signature replay detected" };
  }
  // Prefer the shared store (Redis when REDIS_URL is set) so multi-instance hubs
  // cannot replay a captured DingTalk (timestamp, sign) pair against a second pod.
  // If the shared replay store throws, fail closed rather than degrading to a
  // process-local map that another instance cannot observe.
  const store = getRateLimitStore();
  if (typeof store.claimReplayNonce === "function") {
    let claimed: boolean;
    try {
      claimed = await store.claimReplayNonce(`itsm-dingtalk:${digest}`, ttlMs);
    } catch {
      return { ok: false, error: "DingTalk replay protection store is temporarily unavailable" };
    }
    if (!claimed) {
      return { ok: false, error: "DingTalk signature replay detected" };
    }
    // Mirror in-process while staying bounded without evicting live replay markers.
    if (seenDingTalkSignatures.size >= DINGTALK_REPLAY_MAX_ENTRIES) {
      pruneExpiredDingTalkSignatures(now);
    }
    if (seenDingTalkSignatures.size < DINGTALK_REPLAY_MAX_ENTRIES) {
      seenDingTalkSignatures.set(digest, now + ttlMs);
    }
    return { ok: true };
  }
  if (seenDingTalkSignatures.size >= DINGTALK_REPLAY_MAX_ENTRIES) {
    pruneExpiredDingTalkSignatures(now);
    if (seenDingTalkSignatures.size >= DINGTALK_REPLAY_MAX_ENTRIES) {
      // Never evict still-live replay markers: fail closed until an entry expires.
      return { ok: false, error: "DingTalk replay protection capacity reached" };
    }
  }
  seenDingTalkSignatures.set(digest, now + ttlMs);
  return { ok: true };
}

export function __clearDingTalkReplayCacheForTest(): void {
  seenDingTalkSignatures.clear();
}

export const __testDingTalkReplay = {
  claim: claimDingTalkReplayNonce,
  map: seenDingTalkSignatures,
  maxEntries: DINGTALK_REPLAY_MAX_ENTRIES,
};

type WebhookInput = {
  connectionId: string;
  rawBody: string;
  signatureHeader: string | null;
  /** The request headers, for the provider-specific schemes. */
  headers?: { get(name: string): string | null } | null;
  json: Record<string, unknown>;
  systemUserId?: string;
  /** Looked up only once the call has verified: a forged request cost 2–3 user queries before. */
  resolveSystemUserId?: (teamId: string | null) => Promise<string | null>;
  /**
   * Called once the signature (and replay check) has passed, before any side effect. The route charges the
   * connection's own rate budget here: charged before verification, anyone who knew the address could
   * spend it and lock the real sender out. A throw aborts the event.
   */
  onVerified?: () => Promise<void>;
};

async function verifyWebhook(input: WebhookInput) {
  const row = await prisma.itsmConnection.findUnique({ where: { id: input.connectionId } });
  // A deleted customer's connection takes no events until it is restored:
  // they would keep creating and changing its hidden tickets.
  if (!row || (row.teamId && (await prisma.team.count({ where: { id: row.teamId, deletedAt: { not: null } } })) > 0)) {
    throw new NotFoundError(t("backend.itsm.itsmConnectionNotFound"));
  }
  if (!row.enabled) throw new ValidationError(t("backend.itsm.connectionIsDisabled"));
  if (!supportsInbound(row.direction)) {
    throw new ValidationError(t("backend.itsm.connectionDoesNotAcceptInboundEvents"));
  }
  const credentials = decryptCredentials(row.credentialsEnc);
  const verified = verifyInboundSignature({
    rawBody: input.rawBody,
    headerSignature: input.signatureHeader,
    secret: inboundSigningSecret(row.provider, credentials),
    provider: row.provider,
    headers: input.headers ?? null,
  });
  const authOutcome =
    verified.ok && row.provider.toLowerCase() === "dingtalk"
      ? await claimDingTalkReplayNonce(row.id, input.headers)
      : verified;
  if (!authOutcome.ok) {
    // The connection id is printed on the ITSM page as the inbound address, so
    // anyone holding it can send junk: one rejected-event row per connection
    // per minute, and the operator's lastError keeps the real sender's last
    // problem instead of the forger's.
    const now = Date.now();
    const last = rejectedEventAt.get(row.id) ?? 0;
    if (now - last >= REJECTED_EVENT_INTERVAL_MS) {
      rejectedEventAt.set(row.id, now);
      await recordEvent({
        connectionId: row.id,
        teamId: row.teamId,
        direction: "inbound",
        eventType: "security.rejected",
        status: "error",
        payload: { reason: authOutcome.error },
        errorMessage: authOutcome.error,
      });
    }
    throw new ForbiddenError(authOutcome.error);
  }
  await input.onVerified?.();
  return { row, credentials };
}

export async function handleInboundWebhook(input: WebhookInput): Promise<{ event: ItsmEventRecord; ticketId: string | null; action: string; challenge?: string }> {
  const { row, credentials } = await verifyWebhook(input);
  let inboundJson = input.json;
  const providerLower = row.provider.toLowerCase();
  if ((providerLower === "feishu" || providerLower === "lark") && typeof inboundJson.encrypt === "string" && inboundJson.encrypt.trim()) {
    const encryptKey = inboundSigningSecret(row.provider, credentials);
    if (!encryptKey) throw new ForbiddenError(t("backend.itsm.storedItsmCredentialsAreCorrupt"));
    try {
      inboundJson = decryptFeishuEventPayload(inboundJson.encrypt.trim(), encryptKey);
    } catch {
      throw new ForbiddenError(t("apiCopy.validation.invalidValue"));
    }
  }

  if ((providerLower === "slack" || providerLower === "feishu" || providerLower === "lark") && inboundJson.type === "url_verification") {
    const challenge = inboundJson.challenge;
    if (typeof challenge !== "string" || !challenge || challenge.length > 4096) {
      throw new ValidationError(t("apiCopy.validation.invalidValue"), { field: "challenge" });
    }
    const event = await recordEvent({ connectionId: row.id, teamId: row.teamId, direction: "inbound", eventType: "url_verification", status: "ok" });
    return { event, ticketId: null, action: "verified", challenge };
  }

  const systemUserId = input.systemUserId ?? (await input.resolveSystemUserId?.(row.teamId)) ?? null;
  if (!systemUserId) throw new BusinessError(t("backend.itsm.noSystemUserForInbound"), undefined, 503);

  const normalized = normalizeInboundTicket(inboundJson, row.provider);
  if (["webhook", "generic_webhook"].includes(providerLower) && !normalized.externalId &&
      (normalized.title || normalized.commentBody || normalized.status || normalized.invalidStatus)) {
    throw new ValidationError(browserT("backend.itsm.signedEventIdRequired", currentCopyLocale()), { field: "externalId" });
  }
  return deliverInboundEvent({ row, normalized, systemUserId });
}
