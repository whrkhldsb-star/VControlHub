import { Prisma } from "@prisma/client";

import { decryptJsonCredentials, encryptJsonCredentials } from "@/lib/crypto/json-credentials";
import { prisma } from "@/lib/db";
import { ValidationError } from "@/lib/errors";
import { t } from "@/lib/i18n/service-translations";

import type {
  ItsmConnectionConfig,
  ItsmConnectionRecord,
  ItsmCredentials,
  ItsmDirection,
  ItsmEventRecord,
  ItsmEventStatus,
  ItsmProvider,
} from "./types";

function iso(d: Date | null | undefined): string | null {
  return d ? d.toISOString() : null;
}

const SENSITIVE_HEADER_RE = /^(?:authorization|proxy-authorization|cookie|x-api-key|api-key|x-auth-token|x-access-token|x-webhook-secret|x-secret|x-token)$|(?:secret|token|apikey|api-key|password|authorization)/i;

export function isSensitiveHeaderName(name: string): boolean {
  return SENSITIVE_HEADER_RE.test(name.trim());
}

function safeWebhookHost(url?: string): string | undefined {
  if (!url?.trim()) return undefined;
  try {
    return new URL(url.trim()).host || undefined;
  } catch {
    return undefined;
  }
}

export function parseConfig(raw: Prisma.JsonValue | null | undefined): ItsmConnectionConfig {
  if (!raw || typeof raw !== "object" || Array.isArray(raw)) return {};
  return raw as ItsmConnectionConfig;
}

/**
 * Split credential-bearing fields (webhookUrl and sensitive custom headers) out of
 * plaintext config so they are persisted inside encrypted credentialsEnc and never
 * returned to API callers.
 */
export function splitConfigSecrets(
  input: ItsmConnectionConfig,
): {
  publicConfig: ItsmConnectionConfig;
  webhookUrl?: string;
  secretHeaders?: Record<string, string>;
} {
  const { webhookUrl, headers, webhookConfigured: _wc, webhookHost: _wh, secretHeaderNames: _sh, ...rest } = input;
  const publicConfig: ItsmConnectionConfig = { ...rest };
  const trimmedUrl = typeof webhookUrl === "string" && webhookUrl.trim() ? webhookUrl.trim() : undefined;
  if (trimmedUrl) {
    publicConfig.webhookConfigured = true;
    const host = safeWebhookHost(trimmedUrl);
    if (host) publicConfig.webhookHost = host;
  }
  const publicHeaders: Record<string, string> = {};
  const secretHeaders: Record<string, string> = {};
  if (headers && typeof headers === "object") {
    for (const [k, v] of Object.entries(headers)) {
      if (isSensitiveHeaderName(k)) secretHeaders[k] = v;
      else publicHeaders[k] = v;
    }
  }
  if (Object.keys(publicHeaders).length > 0) publicConfig.headers = publicHeaders;
  const secretHeaderNames = Object.keys(secretHeaders);
  if (secretHeaderNames.length > 0) publicConfig.secretHeaderNames = secretHeaderNames;
  return {
    publicConfig,
    ...(trimmedUrl ? { webhookUrl: trimmedUrl } : {}),
    ...(secretHeaderNames.length > 0 ? { secretHeaders } : {}),
  };
}

/**
 * The config a delivery runs with: the public config plus the webhook URL and private headers of the sealed
 * credentials. A config that still holds a URL or private header itself (written before they moved into the
 * credentials, and not moved by the release step) is refused rather than sent from plain text.
 */
export function resolveRuntimeConfig(
  rawConfig: Prisma.JsonValue | ItsmConnectionConfig | null | undefined,
  credentials: ItsmCredentials,
): ItsmConnectionConfig {
  const base = parseConfig(rawConfig as Prisma.JsonValue | null | undefined);
  const held = splitConfigSecrets(base);
  if (held.webhookUrl || held.secretHeaders) throw new ValidationError(t("backend.itsm.configHoldsSecrets"));
  const effectiveUrl = credentials.webhookUrl?.trim() || undefined;
  const mergedHeaders =
    base.headers || credentials.secretHeaders
      ? { ...(base.headers ?? {}), ...(credentials.secretHeaders ?? {}) }
      : undefined;
  return {
    ...base,
    ...(effectiveUrl ? { webhookUrl: effectiveUrl } : {}),
    ...(mergedHeaders && Object.keys(mergedHeaders).length > 0 ? { headers: mergedHeaders } : {}),
  };
}

/**
 * A connection whose config still holds its webhook URL or private headers, as releases before they moved into the
 * sealed credentials wrote it: the config and credentials it is stored as now, merged as the runtime config merged
 * them (a URL already in the credentials wins, and so does a private header of the same name; a header the
 * credentials hold stays private). Null when the config holds neither. Used by the release step.
 */
export function moveConfigSecretsIntoCredentials(
  rawConfig: Prisma.JsonValue | null | undefined,
  credentials: ItsmCredentials,
): { config: ItsmConnectionConfig; credentials: ItsmCredentials } | null {
  const base = parseConfig(rawConfig);
  const held = splitConfigSecrets(base);
  if (!held.webhookUrl && !held.secretHeaders) return null;
  const secretHeaders = { ...held.secretHeaders, ...credentials.secretHeaders };
  const { publicConfig, webhookUrl } = splitConfigSecrets({
    ...base,
    webhookUrl: credentials.webhookUrl?.trim() || held.webhookUrl,
    headers: Object.fromEntries(Object.entries(base.headers ?? {}).filter(([name]) => !Object.hasOwn(secretHeaders, name))),
  });
  const names = Object.keys(secretHeaders);
  if (names.length > 0) publicConfig.secretHeaderNames = names;
  return {
    config: publicConfig,
    credentials: { ...credentials, ...(webhookUrl ? { webhookUrl } : {}), ...(names.length > 0 ? { secretHeaders } : {}) },
  };
}

function sanitizeConfigForResponse(
  rawConfig: Prisma.JsonValue | null | undefined,
  credentialsEnc: string,
): ItsmConnectionConfig {
  const base = parseConfig(rawConfig);
  let creds: ItsmCredentials = {};
  if (credentialsEnc) {
    try {
      creds = decryptCredentials(credentialsEnc);
    } catch {
      creds = {};
    }
  }
  const { publicConfig } = splitConfigSecrets(base);
  const effectiveUrl = creds.webhookUrl?.trim() || base.webhookUrl?.trim();
  if (effectiveUrl) {
    publicConfig.webhookConfigured = true;
    const host = safeWebhookHost(effectiveUrl);
    if (host) publicConfig.webhookHost = host;
  } else if (base.webhookConfigured) {
    publicConfig.webhookConfigured = true;
    if (base.webhookHost) publicConfig.webhookHost = base.webhookHost;
  }
  const secretNames = new Set([
    ...(publicConfig.secretHeaderNames ?? []),
    ...Object.keys(creds.secretHeaders ?? {}),
    ...(base.secretHeaderNames ?? []),
  ]);
  if (secretNames.size > 0) {
    publicConfig.secretHeaderNames = [...secretNames];
  }
  return publicConfig;
}

export function encryptCredentials(creds: ItsmCredentials): string {
  return encryptJsonCredentials(creds);
}

export function decryptCredentials(enc: string): ItsmCredentials {
  if (!enc) return {};
  return decryptJsonCredentials<ItsmCredentials>(enc, t("backend.itsm.storedItsmCredentialsAreCorrupt"));
}

export function toConnectionRecord(row: {
  id: string;
  name: string;
  provider: string;
  direction: string;
  enabled: boolean;
  credentialsEnc: string;
  config: Prisma.JsonValue;
  teamId: string | null;
  lastOutboundAt: Date | null;
  lastInboundAt: Date | null;
  lastError: string | null;
  createdById: string | null;
  createdAt: Date;
  updatedAt: Date;
}): ItsmConnectionRecord {
  return {
    id: row.id,
    name: row.name,
    provider: row.provider as ItsmProvider,
    direction: row.direction as ItsmDirection,
    enabled: row.enabled,
    config: sanitizeConfigForResponse(row.config, row.credentialsEnc),
    hasCredentials: Boolean(row.credentialsEnc),
    teamId: row.teamId,
    lastOutboundAt: iso(row.lastOutboundAt),
    lastInboundAt: iso(row.lastInboundAt),
    lastError: row.lastError,
    createdById: row.createdById,
    createdAt: row.createdAt.toISOString(),
    updatedAt: row.updatedAt.toISOString(),
  };
}

export function toEventRecord(row: {
  id: string;
  connectionId: string | null;
  direction: string;
  eventType: string;
  ticketId: string | null;
  status: string;
  externalId: string | null;
  payload: Prisma.JsonValue;
  errorMessage: string | null;
  createdAt: Date;
}): ItsmEventRecord {
  const payload =
    row.payload && typeof row.payload === "object" && !Array.isArray(row.payload)
      ? (row.payload as Record<string, unknown>)
      : {};
  const visiblePayload = { ...payload };
  delete visiblePayload.snapshot;
  return {
    id: row.id,
    connectionId: row.connectionId,
    direction: row.direction as ItsmEventRecord["direction"],
    eventType: row.eventType,
    ticketId: row.ticketId,
    status: row.status as ItsmEventStatus,
    externalId: row.externalId,
    payload: visiblePayload,
    errorMessage: row.errorMessage,
    createdAt: row.createdAt.toISOString(),
  };
}

export { supportsInbound, supportsOutbound } from "./types";

export async function recordEvent(input: {
  connectionId: string | null;
  teamId: string | null;
  direction: "inbound" | "outbound";
  eventType: string;
  ticketId?: string | null;
  status: ItsmEventStatus;
  externalId?: string | null;
  payload?: Record<string, unknown>;
  errorMessage?: string | null;
}): Promise<ItsmEventRecord> {
  try {
    const row = await prisma.itsmEvent.create({
      data: {
        connectionId: input.connectionId,
        teamId: input.teamId, ownerBound: true,
        direction: input.direction,
        eventType: input.eventType,
        ticketId: input.ticketId ?? null,
        status: input.status,
        externalId: input.externalId ?? null,
        payload: { ...input.payload, terminalAtMs: Date.now() } as Prisma.InputJsonValue,
        errorMessage: input.errorMessage ?? null,
      },
    });
    return toEventRecord(row);
  } catch (err) {
    const code =
      err && typeof err === "object" && "code" in err
        ? String((err as { code?: unknown }).code ?? "")
        : "";
    // Deduplicate ONLY on the (connectionId, externalId) unique violation.
    // Every other Prisma error (P2003 FK, P2025, …) is a real failure and
    // must propagate — treating it as "duplicate event" silently converts
    // a lost write into a false success.
    if (code === "P2002" && input.externalId) {
      const existing = await prisma.itsmEvent.findFirst({
        where: {
          connectionId: input.connectionId,
          direction: input.direction, externalId: input.externalId, teamId: input.teamId, ownerBound: true,
        },
        orderBy: { createdAt: "desc" },
      });
      if (existing) return toEventRecord(existing);
    }
    throw err;
  }
}
