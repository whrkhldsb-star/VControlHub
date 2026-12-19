import { Prisma } from "@prisma/client";

import { sessionHasPermission } from "@/lib/auth/authorization";
import type { SessionPayload } from "@/lib/auth/session";
import { lockLiveCustomer, teamCreateData, seesAllCustomers } from "@/lib/auth/team-scope";
import { prisma } from "@/lib/db";
import { NotFoundError, ValidationError } from "@/lib/errors";
import { t } from "@/lib/i18n/service-translations";
import { collectOptionPages } from "@/lib/db/collect-option-pages";
import { createLogger } from "@/lib/logging";

import { assertOutboundReady } from "./adapters";
import { eventsWithQueuedDelivery, legacyReviewEventIds, listOutboundBacklog, resumePausedDeliveries } from "./outbox";
import { createItsmConnectionSchema, updateItsmConnectionSchema } from "./schema";
import {
  decryptCredentials,
  encryptCredentials,
  parseConfig,
  resolveRuntimeConfig,
  splitConfigSecrets,
  supportsOutbound,
  toConnectionRecord,
  toEventRecord,
} from "./service-internals";
import type {
  ItsmConnectionConfig,
  ItsmConnectionRecord,
  ItsmEventRecord,
  ItsmProvider,
} from "./types";

const logger = createLogger("itsm");

type ConnectionSession = Pick<
  SessionPayload,
  "userId" | "roles" | "currentTeamId"
>;

export function connectionScope(session?: ConnectionSession): Record<string, unknown> {
  if (!session || seesAllCustomers(session)) return {};
  if (session.currentTeamId) return { teamId: session.currentTeamId };
  // Legacy unassigned connections are private to their creator. They are not
  // global integrations that every tenant can inspect or mutate.
  return { teamId: null, createdById: session.userId };
}

/** Exclude soft-deleted (archived) customer teams when operating in all-customers mode. */
async function liveConnectionScope(session?: ConnectionSession): Promise<Record<string, unknown>> {
  const base = connectionScope(session);
  if (session && !seesAllCustomers(session)) return base;
  if (typeof prisma.team?.findMany !== "function") return base;
  const archived = await prisma.team.findMany({
    where: { deletedAt: { not: null } },
    select: { id: true },
  });
  if (!Array.isArray(archived) || archived.length === 0) return base;
  return { ...base, OR: [{ teamId: null }, { teamId: { notIn: archived.map((row) => row.id) } }] };
}

export async function isArchivedItsmTeam(teamId: string | null | undefined): Promise<boolean> {
  if (!teamId) return false;
  if (typeof prisma.team?.findFirst === "function") {
    const row = await prisma.team.findFirst({
      where: { id: teamId, deletedAt: { not: null } },
      select: { id: true },
    });
    return Boolean(row);
  }
  if (typeof prisma.team?.count === "function") {
    return (await prisma.team.count({ where: { id: teamId, deletedAt: { not: null } } })) > 0;
  }
  return false;
}

function resolveConnectionTeamId(
  session: Pick<SessionPayload, "userId" | "roles" | "currentTeamId"> | null | undefined,
  bodyTeamId: string | null | undefined,
): string | null {
  if (session && sessionHasPermission(session, "team:manage") && bodyTeamId !== undefined) {
    return bodyTeamId;
  }
  if (session) {
    const fromSession = teamCreateData(session).teamId;
    return fromSession !== undefined ? fromSession : null;
  }
  return bodyTeamId !== undefined ? bodyTeamId : null;
}

export async function createItsmConnection(
  input: unknown,
  session?: Pick<SessionPayload, "userId" | "roles" | "currentTeamId"> | null,
): Promise<ItsmConnectionRecord> {
  const parsed = createItsmConnectionSchema.parse(input);
  const direction = parsed.direction ?? "bidirectional";
  const rawConfig = (parsed.config ?? {}) as ItsmConnectionConfig;
  const { publicConfig, webhookUrl: secretWebhookUrl, secretHeaders } = splitConfigSecrets(rawConfig);
  const credentials = {
    ...(parsed.credentials ?? {}),
    ...(secretWebhookUrl ? { webhookUrl: secretWebhookUrl } : {}),
    ...(secretHeaders ? { secretHeaders } : {}),
  };
  const runtimeConfig = resolveRuntimeConfig(publicConfig, credentials);
  if (parsed.enabled !== false && supportsOutbound(direction)) {
    assertOutboundReady(parsed.provider, runtimeConfig, credentials);
  }
  const teamId = resolveConnectionTeamId(session, parsed.teamId);
  const createData = {
    name: parsed.name,
    provider: parsed.provider,
    direction,
    enabled: parsed.enabled ?? true,
    credentialsEnc: encryptCredentials(credentials),
    config: publicConfig as Prisma.InputJsonValue,
    teamId,
    createdById: session?.userId ?? null,
  };
  let row;
  if (teamId) {
    if (typeof prisma.$transaction === "function") {
      row = await prisma.$transaction(async (tx) => {
        await lockLiveCustomer(tx, teamId);
        return tx.itsmConnection.create({ data: createData });
      });
    } else {
      const live = typeof prisma.team?.findFirst === "function"
        ? await prisma.team.findFirst({ where: { id: teamId, deletedAt: null }, select: { id: true } })
        : !(await isArchivedItsmTeam(teamId));
      if (!live) throw new NotFoundError(t("backend.customer.notFound"));
      row = await prisma.itsmConnection.create({ data: createData });
    }
  } else {
    row = await prisma.itsmConnection.create({ data: createData });
  }
  return toConnectionRecord(row);
}

export async function listItsmConnections(
  session?: Pick<SessionPayload, "userId" | "roles" | "currentTeamId">,
): Promise<ItsmConnectionRecord[]> {
  const where = await liveConnectionScope(session);
  const rows = await collectOptionPages(page => prisma.itsmConnection.findMany({
    where,
    orderBy: [{ enabled: "desc" }, { updatedAt: "desc" }, { id: "desc" }],
    ...page,
  }));
  const records = rows.map(toConnectionRecord);
  // Which connections have a ticket stream waiting for an operator. Best effort: the list is still the list
  // when this read fails. The failure is logged: swallowed, a list that never showed a backlog looked the
  // same as one with nothing waiting.
  const backlog = typeof prisma.$queryRaw === "function"
    ? await listOutboundBacklog(rows.map((row) => row.id)).catch((error: unknown) => {
      logger.warn("ITSM outbound backlog could not be read; the connection list is shown without it", error, { connections: rows.length });
      return null;
    })
    : null;
  if (backlog) {
    for (const record of records) {
      const blocked = backlog.get(record.id);
      if (blocked) record.outboundBacklog = blocked;
    }
  }
  return records;
}

export async function getItsmConnection(
  id: string,
  session?: Pick<SessionPayload, "userId" | "roles" | "currentTeamId">,
): Promise<ItsmConnectionRecord> {
  const row = await prisma.itsmConnection.findFirst({
    where: { id, ...connectionScope(session) },
  });
  if (!row || (await isArchivedItsmTeam(row.teamId))) {
    throw new NotFoundError(t("backend.itsm.itsmConnectionNotFound"));
  }
  return toConnectionRecord(row);
}

export async function updateItsmConnection(
  id: string,
  input: unknown,
  session?: Pick<SessionPayload, "userId" | "roles" | "currentTeamId">,
): Promise<ItsmConnectionRecord> {
  const parsed = updateItsmConnectionSchema.parse(input);
  const existing = await prisma.itsmConnection.findFirst({
    where: { id, ...connectionScope(session) },
  });
  if (!existing || (await isArchivedItsmTeam(existing.teamId))) {
    throw new NotFoundError(t("backend.itsm.itsmConnectionNotFound"));
  }

  const data: Prisma.ItsmConnectionUpdateManyMutationInput = {};
  if (parsed.name !== undefined) data.name = parsed.name;
  if (parsed.direction !== undefined) data.direction = parsed.direction;
  if (parsed.enabled !== undefined) data.enabled = parsed.enabled;
  if (parsed.teamId !== undefined && (!session || sessionHasPermission(session, "team:manage"))) {
    if (parsed.teamId !== existing.teamId) throw new ValidationError(t("backend.itsm.newConnectionForCustomer"));
  }
  const existingCreds = existing.credentialsEnc ? decryptCredentials(existing.credentialsEnc) : {};
  const prevRuntimeConfig = resolveRuntimeConfig(existing.config, existingCreds);
  const previous = splitConfigSecrets(prevRuntimeConfig);
  // Older Slack/Feishu forms used the outbound secret as the inbound key too.
  // Rotate that legacy value only when there was no independent signing key.
  const nativeSigning = existing.provider === "slack" || existing.provider === "feishu";
  const rotatingSharedKey = nativeSigning
    && existingCreds.webhookSecret && (!existingCreds.signingSecret || existingCreds.signingSecret === existingCreds.webhookSecret)
    && parsed.credentials?.signingSecret;
  let nextPublicConfig: ItsmConnectionConfig | undefined;
  let nextSecretUrl = previous.webhookUrl;
  let nextSecretHeaders = previous.secretHeaders;
  let credentialsChanged = parsed.credentials !== undefined;
  if (parsed.config !== undefined) {
    // Older records stored the URL and some private headers in config. Migrate them
    // in the same write that replaces config, including edits to disabled connections.
    const legacy = splitConfigSecrets(parseConfig(existing.config));
    if (legacy.webhookUrl || legacy.secretHeaders) credentialsChanged = true;
    const split = splitConfigSecrets(parsed.config as ItsmConnectionConfig);
    const nextUrl = split.webhookUrl ?? "";
    if (nextUrl && nextUrl !== previous.webhookUrl) {
      const nextCreds = parsed.credentials;
      const missingAccessToken = Boolean(existingCreds.accessToken) && !nextCreds?.accessToken;
      const missingWebhookSecret = Boolean(existingCreds.webhookSecret) && !nextCreds?.webhookSecret && !rotatingSharedKey;
      const missingSigningSecret = nativeSigning && existingCreds.signingSecret && !nextCreds?.signingSecret;
      const missingSecretHeaders = previous.secretHeaders && parsed.config.headers === undefined;
      if (missingAccessToken || missingWebhookSecret || missingSecretHeaders || missingSigningSecret) {
        throw new ValidationError(t("backend.itsm.webhookCredentialsRequiredOnUrlChange"));
      }
      nextSecretUrl = nextUrl;
      credentialsChanged = true;
    } else if (nextUrl) {
      nextSecretUrl = nextUrl;
      credentialsChanged = true;
    } else if (parsed.config.webhookUrl === "") {
      nextSecretUrl = undefined;
      credentialsChanged = true;
    } else if (nextSecretUrl) {
      // Partial config edit omitted webhookUrl: preserve stored encrypted URL.
      split.publicConfig.webhookConfigured = true;
      const prevHost = previous.publicConfig.webhookHost;
      if (prevHost) split.publicConfig.webhookHost = prevHost;
    }
    // Headers left out of the edit stay, the plain ones like the encrypted ones below: the edit form
    // never sees a header value, so it cannot send them back.
    const prevPublicHeaders = previous.publicConfig.headers;
    if (parsed.config.headers === undefined && prevPublicHeaders && Object.keys(prevPublicHeaders).length > 0) {
      split.publicConfig.headers = prevPublicHeaders;
    }
    if (split.secretHeaders) {
      nextSecretHeaders = split.secretHeaders;
      credentialsChanged = true;
    } else if (parsed.config.headers === undefined && nextSecretHeaders && Object.keys(nextSecretHeaders).length > 0) {
      split.publicConfig.secretHeaderNames = Object.keys(nextSecretHeaders);
    } else if (parsed.config.headers !== undefined) {
      // Explicit headers replacement without sensitive entries clears stored secret headers.
      nextSecretHeaders = undefined;
      credentialsChanged = true;
    }
    nextPublicConfig = split.publicConfig;
    if (parsed.config.createOnInbound === undefined && prevRuntimeConfig.createOnInbound !== undefined) {
      nextPublicConfig.createOnInbound = prevRuntimeConfig.createOnInbound;
    }
    data.config = nextPublicConfig as Prisma.InputJsonValue;
  }
  const enabled = parsed.enabled ?? existing.enabled;
  if (enabled || credentialsChanged) {
    const credentials = {
      ...existingCreds,
      ...(rotatingSharedKey ? { webhookSecret: rotatingSharedKey } : {}),
      ...parsed.credentials,
      ...(nextSecretUrl ? { webhookUrl: nextSecretUrl } : { webhookUrl: undefined }),
      ...(nextSecretHeaders ? { secretHeaders: nextSecretHeaders } : { secretHeaders: undefined }),
    };
    if (!credentials.webhookUrl) delete credentials.webhookUrl;
    if (!credentials.secretHeaders) delete credentials.secretHeaders;
    if (credentialsChanged) data.credentialsEnc = encryptCredentials(credentials);
    if (enabled) {
      const direction = parsed.direction ?? existing.direction;
      const config = resolveRuntimeConfig(nextPublicConfig ?? parseConfig(existing.config), credentials);
      const { webhookConfigured: _wc, webhookHost: _wh, secretHeaderNames: _sh, ...schemaConfig } = config;
      const { webhookUrl: _wu, secretHeaders: _shs, ...schemaCredentials } = credentials;
      // Older generic connections used the provider spelling "webhook".
      const provider = existing.provider === "webhook" ? "generic_webhook" : existing.provider;
      createItsmConnectionSchema.parse({
        name: parsed.name ?? existing.name,
        provider,
        direction,
        credentials: schemaCredentials,
        config: schemaConfig,
      });
      if (supportsOutbound(direction)) assertOutboundReady(provider as ItsmProvider, config, credentials);
    }
  }

  const applyUpdate = async (db: Prisma.TransactionClient) => {
    const updated = await db.itsmConnection.updateMany({
      where: { ...connectionScope(session), id, teamId: existing.teamId, updatedAt: existing.updatedAt },
      data,
    });
    if (updated.count === 0)
      throw new NotFoundError(t("backend.itsm.itsmConnectionNotFound"));
    const row = await db.itsmConnection.findUnique({ where: { id } });
    if (!row) throw new NotFoundError(t("backend.itsm.itsmConnectionNotFound"));
    if (row.enabled && supportsOutbound(row.direction) && (!existing.enabled || !supportsOutbound(existing.direction))) {
      await resumePausedDeliveries(db, id, existing.teamId);
    }
    return row;
  };
  const teamId = existing.teamId;
  const row = typeof prisma.$transaction === "function"
    ? await prisma.$transaction(async (tx) => {
        if (teamId) await lockLiveCustomer(tx, teamId);
        return applyUpdate(tx);
      })
    : await applyUpdate(prisma);
  return toConnectionRecord(row);
}

export async function deleteItsmConnection(
  id: string,
  session?: Pick<SessionPayload, "userId" | "roles" | "currentTeamId">,
): Promise<void> {
  const deleted = await prisma.itsmConnection.deleteMany({
    where: { id, ...(await liveConnectionScope(session)) },
  });
  if (deleted.count === 0) throw new NotFoundError(t("backend.itsm.itsmConnectionNotFound"));
}

export async function listItsmEvents(input?: {
  connectionId?: string;
  ticketId?: string;
  limit?: number;
  /**
   * Only outbound ticket deliveries that wait for an operator: `unknown` or `error`, with no retry still
   * queued. Oldest first — the head of a stalled stream is its oldest event, and the newest-first log
   * of the last few events may no longer reach it.
   */
  needsAttention?: boolean;
  after?: { createdAt: Date; id: string };
  session?: Pick<SessionPayload, "userId" | "roles" | "currentTeamId">;
}): Promise<ItsmEventRecord[]> {
  const session = input?.session;
  const owner = !session || seesAllCustomers(session) ? await liveConnectionScope(session) : {
    ownerBound: true,
    teamId: session.currentTeamId ?? null,
    ...(!session.currentTeamId ? { connection: connectionScope(session) } : {}),
  };
  const where: Prisma.ItsmEventWhereInput = {
    ...(input?.connectionId ? { connectionId: input.connectionId } : {}),
    ...(input?.ticketId ? { ticketId: input.ticketId } : {}),
    ...owner,
  };
  const take = Math.min(Math.max(Math.trunc(input?.limit ?? 100), 1), input?.needsAttention ? 201 : 200);
  if (!input?.needsAttention) {
    const rows = await prisma.itsmEvent.findMany({ where, orderBy: [{ createdAt: "desc" }, { id: "desc" }], take });
    return rows.map(toEventRecord);
  }

  // Apply the display limit after filtering. A full page of automatic retries
  // or historical receipts must not hide a stalled stream from the operator.
  const result: ItsmEventRecord[] = [];
  const batchSize = 200;
  const after = input.after;
  const filters: Prisma.ItsmEventWhereInput[] = [];
  if (!session || seesAllCustomers(session)) {
    filters.push({ OR: [{ ownerBound: true }, { id: { in: await legacyReviewEventIds() } }] });
  }
  if (after) filters.push({ OR: [{ createdAt: { gt: after.createdAt } }, { createdAt: after.createdAt, id: { gt: after.id } }] });
  let cursor: string | undefined;
  while (result.length < take) {
    const rows = await prisma.itsmEvent.findMany({
      where: {
        ...where, direction: "outbound", status: { in: ["unknown", "error"] }, ticketId: input.ticketId ?? { not: null },
        AND: filters,
      },
      orderBy: [{ createdAt: "asc" }, { id: "asc" }],
      ...(cursor ? { cursor: { id: cursor }, skip: 1 } : {}),
      take: batchSize,
    });
    const last = rows.at(-1);
    if (!last) break;
    const retrying = await eventsWithQueuedDelivery(rows.map((row) => row.id));
    for (const row of rows) {
      if (retrying.has(row.id)) continue;
      result.push(toEventRecord(row));
      if (result.length === take) return result;
    }
    if (rows.length < batchSize) break;
    cursor = last.id;
  }
  return result;
}
