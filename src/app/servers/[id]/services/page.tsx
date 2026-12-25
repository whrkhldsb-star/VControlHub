import { notFound } from "next/navigation";
import { sessionHasPermission } from "@/lib/auth/authorization";
import { requirePagePermission } from "@/lib/auth/page-guard";
import { findServicesServer } from "@/lib/server-services";
import { ServerServicesClient } from "./services-client";

export const dynamic = "force-dynamic";

export default async function ServerServicesPage({ params }: { params: Promise<{ id: string }> }) {
  const { id } = await params;
  const session = await requirePagePermission("server:read", { redirectTo: `/servers/${encodeURIComponent(id)}/services` });
  const server = await findServicesServer(session, id);
  if (!server) notFound();
  return (
    <ServerServicesClient
      server={{ id: server.id, name: server.name, windows: server.operatingSystem === "WINDOWS" }}
      canFile={sessionHasPermission(session, "command:create")}
      canFollow={sessionHasPermission(session, "command:read")}
      canAskAi={sessionHasPermission(session, "ai:chat")}
    />
  );
}
