/**
 * ITSM/IM bidirectional integration types (FEAT-ITSM-IM-BIDI).
 *
 * Credentials never leave the service layer unencrypted.
 * Clients only see hasCredentials / last* metadata.
 */

export const ITSM_PROVIDER_VALUES = [
  "generic_webhook",
  "slack",
  "telegram",
  "dingtalk",
  "feishu",
] as const;
export type ItsmProvider = (typeof ITSM_PROVIDER_VALUES)[number];

export const ITSM_DIRECTION_VALUES = ["outbound", "inbound", "bidirectional"] as const;
export type ItsmDirection = (typeof ITSM_DIRECTION_VALUES)[number];

export function supportsOutbound(direction: string): boolean {
  return direction === "outbound" || direction === "bidirectional";
}

export function supportsInbound(direction: string): boolean {
  return direction === "inbound" || direction === "bidirectional";
}

export const ITSM_EVENT_STATUS_VALUES = ["pending", "ok", "error", "unknown", "ignored"] as const;
export type ItsmEventStatus = (typeof ITSM_EVENT_STATUS_VALUES)[number];

export const ITSM_EVENT_DIRECTION_VALUES = ["inbound", "outbound"] as const;
export type ItsmEventDirection = (typeof ITSM_EVENT_DIRECTION_VALUES)[number];

/** Plain config (no secrets). */
export type ItsmConnectionConfig = {
  /** Outbound HTTPS webhook URL (write-only input; redacted in API responses). */
  webhookUrl?: string;
  /** Whether an outbound webhook URL is configured (non-secret summary). */
  webhookConfigured?: boolean;
  /** Non-secret host label of the configured webhook URL. */
  webhookHost?: string;
  /** Names of configured sensitive headers stored encrypted (values never returned). */
  secretHeaderNames?: string[];
  /** Generic receiver guarantees deduplication by Idempotency-Key. */
  idempotentDelivery?: boolean;
  /** Telegram chat id / Slack channel label / display target */
  chatId?: string;
  /** Default priority for inbound-created tickets */
  defaultPriority?: string;
  /** Default category for inbound-created tickets */
  defaultCategory?: string;
  /** When true, inbound ticket.create creates a local Ticket row */
  createOnInbound?: boolean;
  /** Optional static headers (no secrets) for generic webhook */
  headers?: Record<string, string>;
  /** Optional template note / workspace label */
  workspace?: string;
};

export type ItsmCredentials = {
  /** Shared HMAC secret for inbound signature verification */
  webhookSecret?: string;
  /** Bot token (Telegram) or app secret */
  botToken?: string;
  /** Provider signing secret (Slack/Feishu style) */
  signingSecret?: string;
  /** Optional API token / access key */
  accessToken?: string;
  /** Encrypted write-only webhook URL (kept out of plaintext config responses). */
  webhookUrl?: string;
  /** Encrypted write-only sensitive headers (e.g. Authorization, X-API-Key). */
  secretHeaders?: Record<string, string>;
};

export interface ItsmConnectionRecord {
  id: string;
  name: string;
  provider: ItsmProvider;
  direction: ItsmDirection;
  enabled: boolean;
  config: ItsmConnectionConfig;
  hasCredentials: boolean;
  teamId: string | null;
  lastOutboundAt: string | null;
  lastInboundAt: string | null;
  lastError: string | null;
  /**
   * Outbound ticket streams stopped at a delivery that needs an operator (ambiguous or failed with no retry
   * left), and the events queued behind them. Absent when nothing is blocked.
   */
  outboundBacklog?: { blocked: number; queued: number };
  createdById: string | null;
  createdAt: string;
  updatedAt: string;
}

export interface ItsmEventRecord {
  id: string;
  connectionId: string | null;
  direction: ItsmEventDirection;
  eventType: string;
  ticketId: string | null;
  status: ItsmEventStatus;
  externalId: string | null;
  payload: Record<string, unknown>;
  errorMessage: string | null;
  createdAt: string;
}

export type ItsmOutboundTicketPayload = {
  eventId?: string;
  occurredAt?: string;
  ticketId: string;
  title: string;
  description: string;
  status: string;
  priority: string;
  category?: string | null;
  eventType: string;
  commentBody?: string;
};

export type ItsmOutboundResult = {
  ok: boolean;
  outcomeUnknown?: boolean;
  statusCode?: number;
  error?: string;
  responseBody?: string;
};
