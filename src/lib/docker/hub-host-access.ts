/**
 * The hub host's own Docker daemon, reached through the mounted `/var/run/docker.sock`, runs the containers every
 * customer shares: `docker compose down` there is a platform-wide action, and a quick service that mounts the socket
 * (Portainer, Gladys) is a container escape onto the control plane. So `docker:manage` alone, part of the default
 * operator role, does not reach it: like a record of no customer, it is reserved for platform managers.
 */
import type { SessionPayload } from "@/lib/auth/session";
import { isGlobalTeamManager } from "@/lib/auth/team-scope";
import { ForbiddenError } from "@/lib/errors";
import { t } from "@/lib/i18n/service-translations";

export function mayUseHubHostDocker(session: SessionPayload | null): boolean {
  return Boolean(session && isGlobalTeamManager(session));
}

/** 403 rather than 404: the hub host is no record whose existence could leak, and the caller should pick a server. */
export function assertHubHostDockerAccess(session: SessionPayload | null): void {
  if (!mayUseHubHostDocker(session)) throw new ForbiddenError(t("backend.docker.hubHostRequiresPlatformManager"));
}
