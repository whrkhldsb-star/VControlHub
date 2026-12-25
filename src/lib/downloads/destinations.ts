import { sessionHasPermission } from "@/lib/auth/authorization";
import { serverTeamWhere, type TeamSession } from "@/lib/auth/team-scope";
import { prisma } from "@/lib/db";
import { t, type Locale } from "@/lib/i18n/service-translations";
import { storageDriverCapabilities } from "@/lib/storage/drivers/capabilities";
import { buildDirectAccessStrategy } from "@/lib/storage/service";
import { downloadDriveSelect } from "./destination";

export async function listDownloadDestinations(session: TeamSession, readable: ReadonlySet<string> | null, locale: Locale) {
  // Strict server scope (null teamId is quarantined legacy data); AND-compose so
  // the credential OR below is not overwritten.
  const fetchServers = (cursor?: string) => prisma.server.findMany({
    where: {
      AND: [
        serverTeamWhere(session, "connect"),
        {
          enabled: true,
          AND: [{ OR: [{ storageNode: { isNot: null } }, { managementMode: "AGENT", agentFileShares: { some: {} } }] }],
          // Direct downloads only need to run a command, which Agent-managed nodes do over the Agent.
          OR: [{ sshKeyId: { not: null } }, { password: { not: null } }, { managementMode: "AGENT" }],
        },
      ],
    },
    take: 200,
    ...(cursor && { cursor: { id: cursor }, skip: 1 }),
    select: {
      id: true,
      teamId: true,
      name: true,
      host: true,
      port: true,
      storageNode: { select: { ...downloadDriveSelect, teamId: true } },
      managementMode: true,
      agentFileShares: { orderBy: { storageNodeId: "asc" }, select: { teamId: true, node: { select: { ...downloadDriveSelect, teamId: true } } } },
    },
    orderBy: [{ name: "asc" }, { id: "asc" }],
  });

  const viewConnection = sessionHasPermission(session, "storage:manage-node");
  const destinations = (servers: Awaited<ReturnType<typeof fetchServers>>) => servers.flatMap(server => {
    const drives = [
      ...(server.storageNode ? [server.storageNode] : []),
      ...(server.managementMode === "AGENT" ? server.agentFileShares.filter(share => share.teamId === server.teamId).map(share => share.node) : []),
    ].filter(node => node.teamId === server.teamId && (!readable || readable.has(node.id)));
    return drives.map(storageNode => ({ ...server, storageNode, multiple: drives.length > 1 }));
  }).map(s => {
    const { serverBinding, transport } = storageDriverCapabilities[s.storageNode.driver ?? "LOCAL"];
    const isFileShare = serverBinding === "file-share";
    const strategy = buildDirectAccessStrategy({
      driver: s.storageNode.driver,
      nodeId: s.storageNode.id,
      host: s.storageNode.host ?? s.host,
      port: s.storageNode.port,
      relativePath: null,
      directAccessMode: s.storageNode.directAccessMode,
      publicBaseUrl: s.storageNode.publicBaseUrl,
      directAccessExpiresSeconds: s.storageNode.directAccessExpiresSeconds,
    });
    const isDirect = strategy.mode === "direct-url";
    const host = s.storageNode.host ?? s.host;
    // A node that names no port of its own is reached on its server's SSH port.
    const port = s.storageNode.port ?? s.port ?? 22;
    const accessStatusLabel = t(isDirect ? "downloadsPage.access.direct" : "downloadsPage.access.relay", locale);
    const accessDescription = !viewConnection ? accessStatusLabel
      : isFileShare ? strategy.description
      : transport === "filesystem"
      ? t("downloadsPage.access.localDesc", locale)
      : isDirect
        ? t(s.storageNode.directAccessMode === "AUTO" ? "downloadsPage.access.directAutoDesc" : "downloadsPage.access.directModeDesc", locale, { host, port })
        : t("downloadsPage.access.relayDesc", locale, { host, port });
    return {
      id: isFileShare ? `drive:${s.storageNode.id}` : s.id,
      serverId: s.id, storageNodeId: s.storageNode.id,
      name: s.multiple || isFileShare ? `${s.name} · ${s.storageNode.name} (${s.storageNode.driver})` : s.name,
      host: viewConnection ? s.host : "",
      storagePath: viewConnection ? s.storageNode.basePath : "/",
      nodeRelativePaths: !viewConnection,
      storageDriver: s.storageNode.driver ?? "LOCAL",
      directAccessMode: s.storageNode.directAccessMode ?? "PROXY",
      directAccessAvailable: isDirect,
      accessTransport: isDirect ? "direct" as const : "relay" as const,
      accessStatusLabel,
      accessDescription,
    };
  });

  const serverList: ReturnType<typeof destinations> = [];
  let cursor: string | undefined;
  do {
    const page = await fetchServers(cursor);
    serverList.push(...destinations(page));
    cursor = page.length === 200 ? page.at(-1)?.id : undefined;
  } while (cursor);

  return serverList;
}
