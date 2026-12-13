import { Prisma } from "@prisma/client";
import type { TeamSession } from "@/lib/auth/team-scope";
import { ConflictError, NotFoundError, ValidationError } from "@/lib/errors";
import type { TFn } from "@/lib/i18n/core";
import { serviceT } from "@/lib/i18n/service-locale";
import { isNativeAgentVersion } from "./agent-version";
import { normalizeServerBilling } from "./billing";
import { withServerLifecycleLock } from "@/lib/ssh/lifecycle-lock";
import { createServerSchema } from "./schema";
import type { ProfileSession } from "./service-internals";
import { findServerProfileForSession } from "./service-profile-includes";
import {
  resolveAuthorizedPolicyTags,
  type CreateProfileInput,
  type ProfileCreate,
  type ProfileUpdate,
  type UpdateServerInput,
} from "./service-profile-input";
import { createWindowsServerProfile, updateWindowsServerProfile } from "./service-profiles-windows";

/** Validate the whole submission before any platform-specific provisioning or persistence. */
export async function createProfileForPlatform<T>(
  input: CreateProfileInput,
  session: ProfileSession | null | undefined,
  createLinux: (payload: ProfileCreate<"LINUX">, session: ProfileSession | null | undefined, t: TFn) => Promise<T>,
) {
  const t = await serviceT();
  const billing = normalizeServerBilling(input.billing);
  const payload = createServerSchema.parse(input);
  const policyTags = resolveAuthorizedPolicyTags(payload.policyTags, [], session) ?? [];
  return payload.operatingSystem === "WINDOWS"
    ? createWindowsServerProfile({ ...payload, policyTags, billing }, session, t)
    : createLinux({ ...payload, policyTags, billing }, session, t);
}

export async function updateProfileForPlatform<T>(
  serverId: string,
  input: UpdateServerInput,
  session: TeamSession | null | undefined,
  updateLinux: (edit: ProfileUpdate, t: TFn) => Promise<T>,
) {
  const t = await serviceT();
  const billing = normalizeServerBilling(input.billing);
  return withServerLifecycleLock(serverId, async () => {
    const current = await findServerProfileForSession(serverId, session);
    if (!current) throw new NotFoundError(t("backend.server.nodeNotFound"));
    if (input.operatingSystem && input.operatingSystem !== (current.operatingSystem ?? "LINUX")) {
      throw new ValidationError(t("backend.server.osImmutable"));
    }
    const modeChanged = input.managementMode !== undefined && input.managementMode !== current.managementMode;
    const hostChanged = input.host !== undefined && input.host.trim().toLowerCase() !== current.host.toLowerCase();
    const portChanged = current.operatingSystem !== "WINDOWS" && input.port !== undefined && Number(input.port) !== current.port;
    // The native vch-agent reaches the hub over its own outbound channel and is replaced only through its unified
    // handover: a new SSH port on the same host keeps it. A script Agent is reinstalled over the new endpoint.
    const keepsNativeAgent = isNativeAgentVersion(current.agentVersion);
    const reconfigureAgent = modeChanged || (current.managementMode === "AGENT" && (hostChanged || (portChanged && !keepsNativeAgent)));
    const edit = { current, input, session, billing, reconfigureAgent };
    try {
      return current.operatingSystem === "WINDOWS"
        ? await updateWindowsServerProfile(edit, t)
        : await updateLinux(edit, t);
    } catch (error) {
      if (error instanceof Prisma.PrismaClientKnownRequestError && error.code === "P2025") {
        throw new ConflictError(t("backend.command.connectionChanged"));
      }
      throw error;
    }
  });
}
