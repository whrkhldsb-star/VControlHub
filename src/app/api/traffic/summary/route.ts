import { apiCopy } from "@/lib/i18n/api-copy";
import { NextRequest, NextResponse } from "next/server";
import { z } from "zod";

import { prisma } from "@/lib/db";
import { withApiRoute } from "@/lib/http/api-guard";
import { createSingleFlight } from "@/lib/concurrency/single-flight";
import { GENERAL_READ_LIMIT } from "@/lib/http/rate-limit-presets";
import { isGlobalTeamManager, serverTeamWhere, storageNodeTeamWhere } from "@/lib/auth/team-scope";
import { sessionHasPermission } from "@/lib/auth/authorization";
import { parseSearchParams } from "@/lib/http/parse-search-params";
import {
  calculateTrafficRate,
  formatBytes,
  formatBytesPerSecond,
  persistTrafficSample,
  selectPrimaryInterface,
  type NetworkDeviceStats,
  type PersistTrafficSampleInput,
} from "@/lib/monitoring/traffic";
import { readLocalNetworkDeviceStats } from "@/lib/monitoring/local-network";
import { sampleRemoteServersTraffic, trafficEndpointKey } from "@/lib/monitoring/remote-traffic";
import { SSH_CONNECTION_SERVER_SELECT, SSH_ENDPOINT_IDENTITY_SELECT } from "@/lib/ssh/server-connection-select";
import { t } from "@/lib/i18n/service-translations";

/**
 * TR-037 R5+: the route used to inline `req.nextUrl.searchParams.get(...)`
 * twice and call `.split(",")` ad hoc. Move both reads behind a
 * `parseSearchParams(...)` zod call so:
 *   - `?iface=` empty string is rejected (we don't want to call
 *     `find(item => item.iface === "")` against the parsed list)
 *   - `?include=remote,junk,remote` doesn't crash on a `,` with no value
 *   - oversized inputs are bounded
 *
 * `include=remote` is the only meaningful value; unknown tokens are still
 * silently dropped inside the handler (no contract break for the SPA).
 */
const trafficSummaryQuerySchema = z.object({
  iface: z.string().trim().min(1).max(64).optional(),
  include: z.string().trim().max(64).optional(),
});

export const dynamic = "force-dynamic";

type CachedTrafficSample = {
  rxBytes: number;
  txBytes: number;
  sampledAt: string;
};

const previousSamples = new Map<string, CachedTrafficSample>();

/**
 * The durable `traffic.sample` worker owns traffic_snapshots and writes one row
 * per primary interface every 5 minutes. This route wrote a row on *every*
 * request as well, and the /traffic page turns one refresh into two requests
 * here (`fetchSummary` plus `fetchRemote`), so a single open tab at the default
 * 30s cadence produced ~5 700 rows a day against the worker's 288 — and each
 * extra row carried a rate diffed against whatever poll happened milliseconds
 * earlier through the shared `previousSamples` slot.
 *
 * The write stays as a fallback for deployments running with workers disabled,
 * but it is held to the worker's own cadence and skips samples whose interval is
 * too short to mean anything.
 */
const REQUEST_PERSIST_MIN_INTERVAL_MS = 5 * 60_000;
const MIN_PERSIST_INTERVAL_SECONDS = 1;
const lastPersistedAt = new Map<string, number>();

function shouldPersistLocalSample(iface: string, intervalSeconds: number) {
  if (intervalSeconds < MIN_PERSIST_INTERVAL_SECONDS) return false;
  const now = Date.now();
  if (now - (lastPersistedAt.get(iface) ?? 0) < REQUEST_PERSIST_MIN_INTERVAL_MS) {
    return false;
  }
  // Claim the slot synchronously: two concurrent polls must not both pass.
  lastPersistedAt.set(iface, now);
  return true;
}

function summarizeInterface(targetKey: string, sample: NetworkDeviceStats) {
  const current = {
    rxBytes: sample.rxBytes,
    txBytes: sample.txBytes,
    sampledAt: new Date().toISOString(),
  };
  const previous = previousSamples.get(targetKey) ?? null;
  previousSamples.set(targetKey, current);
  const rate = calculateTrafficRate(previous, current);
  return {
    iface: sample.iface,
    rxBytes: sample.rxBytes,
    txBytes: sample.txBytes,
    rxLabel: formatBytes(sample.rxBytes),
    txLabel: formatBytes(sample.txBytes),
    rxRateBytesPerSecond: rate.rxBytesPerSecond,
    txRateBytesPerSecond: rate.txBytesPerSecond,
    rxRateLabel: formatBytesPerSecond(rate.rxBytesPerSecond),
    txRateLabel: formatBytesPerSecond(rate.txBytesPerSecond),
    intervalSeconds: rate.intervalSeconds,
  };
}

async function persistTrafficSampleBestEffort(input: PersistTrafficSampleInput) {
  try {
    await persistTrafficSample(input);
  } catch {
    // Best-effort history only; live response must not fail because the DB write failed.
  }
}

async function persistLocalInterfaceSample(iface: string, sample: ReturnType<typeof summarizeInterface>) {
  await persistTrafficSampleBestEffort({
    source: "local",
    serverId: null,
    iface,
    rxBytes: sample.rxBytes,
    txBytes: sample.txBytes,
    rxRateBps: sample.rxRateBytesPerSecond,
    txRateBps: sample.txRateBytesPerSecond,
  });
}

function describeStorageTrafficSource(node: {
  driver: string;
  serverId: string | null;
  host: string | null;
  port: number | null;
  server?: { id: string; name: string; host: string; port: number } | null;
}) {
  if (node.driver === "LOCAL") {
    return {
      trafficSource: t("backend.traffic.source.local"),
      trafficSourceLabel: t("backend.traffic.source.localLabel"),
      trafficSourceDetail: t("backend.traffic.source.localDetail"),
      remoteServerId: null as string | null,
    };
  }

  if (node.server) {
    return {
      trafficSource: t("backend.traffic.source.bound"),
      trafficSourceLabel: t("backend.traffic.source.boundLabel", { name: node.server.name }),
      trafficSourceDetail: t("backend.traffic.source.boundDetail", { name: node.server.name, host: node.server.host, port: node.server.port }),
      remoteServerId: node.server.id,
    };
  }

  const host = node.host?.trim();
  return {
    trafficSource: t("backend.traffic.source.remoteSftp"),
    trafficSourceLabel: host
      ? t("backend.traffic.source.remoteSftpLabel", { host })
      : t("backend.traffic.source.remoteSftpUnconfigured"),
    trafficSourceDetail: host
      ? t("backend.traffic.source.remoteSftpDetail", { host, port: node.port ?? 22 })
      : t("backend.traffic.source.remoteSftpNoHost"),
    remoteServerId: null,
  };
}

/**
 * One remote sampling opens an SSH session (or queues an Agent job) per visible server. Every request used to do its
 * own, so any account with server:read could multiply them by polling, several open /traffic tabs did the same, and
 * the rates were computed against samples other callers had just taken. Callers asking about the same servers share
 * one sampling for a few seconds; the sample only concerns the servers they may see, so sharing leaks nothing.
 */
const REMOTE_TRAFFIC_SHARE_MS = 10_000;
const remoteTrafficFlight = createSingleFlight<Awaited<ReturnType<typeof sampleRemoteServersTraffic>>>({
  ttlMs: REMOTE_TRAFFIC_SHARE_MS,
  maxKeys: 64,
});

export async function GET(req: NextRequest) {
  return withApiRoute(
    req,
    { permission: "server:read", optionalTokenPermissions: ["storage:read", "storage:manage-node"], rateLimit: GENERAL_READ_LIMIT, errorMessage: apiCopy("apiCopy.failed.to.fetch.traffic.summary.0ac2f2fb") },
    async (ctx) => {
      const session = ctx.session;
      const q = parseSearchParams(req, trafficSummaryQuerySchema);
      const selectedIface = q.iface ?? "";
      const includeRemote =
        (q.include ?? "").split(",").map((token) => token.trim()).includes("remote");

      const hubVisible = isGlobalTeamManager(session);
      const interfaces = hubVisible ? await readLocalNetworkDeviceStats() : [];
      // Summarize each local interface once per request. Calling summarize twice
      // for the primary iface advanced the previousSamples cache mid-request and
      // made primary rates nearly always 0 after the first poll. And do it now,
      // with the counters just read: done after waiting for remote sampling,
      // these older counters were stored under the later time over a newer
      // poll's, giving a zero rate and then a spike.
      const summarizedInterfaces = interfaces.map((item) =>
        summarizeInterface(`local:${item.iface}`, item),
      );
      const primary = selectedIface
        ? (interfaces.find((item) => item.iface === selectedIface) ?? selectPrimaryInterface(interfaces))
        : selectPrimaryInterface(interfaces);

      // Servers are security roots: this route hands back their host/port and,
      // with `include=remote`, loads their SSH credentials and dials out. A null
      // teamId is quarantined legacy data, never a shared VPS, so the strict
      // filter applies here even though storage nodes use the loose one.
      const serverFilter = serverTeamWhere(session);
      const readServers = () => prisma.server.findMany({
        where: { enabled: true, ...serverFilter },
        select: { id: true, name: true, ...SSH_ENDPOINT_IDENTITY_SELECT, teamId: true, origin: true, operatingSystem: true },
        orderBy: [{ name: "asc" }, { id: "asc" }], take: 201,
      });
      const initial = includeRemote ? await readServers() : [];
      const bindings = new Map(initial.slice(0, 200).map(server => [server.id, trafficEndpointKey(server)]));
      const sample = includeRemote ? await remoteTrafficFlight.run(
        JSON.stringify([...bindings.values()].sort()),
        () => sampleRemoteServersTraffic(initial.slice(0, 200), (batch) => prisma.server.findMany({
          where: { enabled: true, id: { in: batch.map((server) => server.id) }, ...serverFilter },
          select: { ...SSH_CONNECTION_SERVER_SELECT, name: true }, orderBy: [{ name: "asc" }, { id: "asc" }],
        }).then(rows => rows.filter(row => bindings.get(row.id) === trafficEndpointKey(row)))),
      ) : null;

      const storageNodes = sessionHasPermission(session, "storage:read")
        ? await prisma.storageNode.findMany({
          where: {
            ...storageNodeTeamWhere(session),
            ...(isGlobalTeamManager(session) || sessionHasPermission(session, "storage:manage-node") ? {} : {
              OR: [
                { accessGrants: { none: { userId: session.userId } } },
                { accessGrants: { some: { userId: session.userId, canRead: true } } },
              ],
            }),
          },
          select: {
            id: true,
            name: true,
            driver: true,
            serverId: true,
            host: true,
            port: true,
            healthStatus: true,
          },
          orderBy: [{ isDefault: "desc" }, { name: "asc" }],
          take: 101,
        }) : [];
      // One row past the cap tells the page that nodes were left out (A2-09).
      const storageNodesTruncated = storageNodes.length > 100;
      if (storageNodesTruncated) storageNodes.length = 100;

      const servers = await readServers();
      const serversTruncated = servers.length > 200;
      if (serversTruncated) servers.length = 200;

      const primarySummary =
        primary
          ? summarizedInterfaces.find((item) => item.iface === primary.iface) ?? null
          : null;
      if (
        primarySummary &&
        shouldPersistLocalSample(primarySummary.iface, primarySummary.intervalSeconds)
      ) {
        void persistLocalInterfaceSample(primarySummary.iface, primarySummary);
      }

      const visibleServers = new Map(servers.map((server) => [server.id, server]));
      // The hub host's own interfaces belong to the platform, like /api/monitoring/stats: a customer sees its servers.
      return NextResponse.json({
        timestamp: new Date().toISOString(),
        truncated: { servers: serversTruncated, storageNodes: storageNodesTruncated },
        currentServer: {
          type: "LOCAL_SERVER",
          id: "local",
          name: t("backend.traffic.currentServerName"),
          primaryInterface: hubVisible ? primarySummary : null,
          interfaces: hubVisible ? summarizedInterfaces : [],
        },
        storageNodes: storageNodes.map((node) => {
          const server = node.serverId ? visibleServers.get(node.serverId) ?? null : null;
          // A bound SFTP node can also store a copy of its server endpoint.
          const visibleNode = node.serverId && !server
            ? { ...node, serverId: null, server: null, host: null, port: null }
            : { ...node, server: server && { id: server.id, name: server.name, host: server.host, port: server.port } };
          const source = describeStorageTrafficSource(visibleNode);
          return {
            id: node.id,
            name: node.name,
            driver: node.driver,
            serverId: visibleNode.server?.id ?? null,
            server: visibleNode.server,
            host: visibleNode.host,
            port: visibleNode.port,
            healthStatus: node.healthStatus,
            ...source,
          };
        }),
        remoteServers: sample?.flatMap((reading) => {
          const server = visibleServers.get(reading.serverId);
          return server && bindings.get(server.id) === trafficEndpointKey(server) ? [{ ...reading, serverName: server.name, host: server.host }] : [];
        }) ?? null,
        servers: servers.map((s) => ({
          id: s.id,
          name: s.name,
          host: s.host,
          port: s.port,
        })),
      });
    },
  );
}
