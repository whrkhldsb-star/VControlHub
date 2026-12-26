import { headers } from "next/headers";

import type { SessionPayload } from "@/lib/auth/session";
import { sessionHasPermission } from "@/lib/auth/authorization";
import { isGlobalTeamManager } from "@/lib/auth/team-scope";
import { config } from "@/lib/config/env";
import { buildQuickServiceAccessUrl } from "@/lib/quick-service/access-url";
import { listQuickServices } from "@/lib/quick-service/service";

/** Only this optional section waits for the service inventory. */
export async function loadSidebarServices(session: SessionPayload) {
  if (session.mustChangePassword || !isGlobalTeamManager(session) || !sessionHasPermission(session, "docker:manage")) return [];
  try {
    const headerStore = await headers();
    const browserHost = headerStore.get("x-forwarded-host") ?? headerStore.get("host");
    const protocol = headerStore.get("x-forwarded-proto") ?? "http";
    const all = await listQuickServices();
    return all
      .filter((s) => s.status === "running" && s.port)
      .map((s) => {
        const accessUrl = buildQuickServiceAccessUrl({
          port: s.port,
          defaultPort: s.port ?? 80,
          browserHost,
          configuredHost: config.app.publicQuickServiceHost,
          protocol,
          path: s.path,
        });
        return accessUrl ? { slug: s.slug, name: s.name, icon: s.icon, path: accessUrl } : null;
      })
      .filter((s): s is { slug: string; name: string; icon: string; path: string } => Boolean(s));
  } catch {
    return [];
  }
}
