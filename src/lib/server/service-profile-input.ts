import { isGlobalTeamManager, serverProfileTeamWhere, type TeamSession } from "@/lib/auth/team-scope";
import { MAX_SERVER_POLICY_TAGS } from "@/lib/command/approval-policy";
import { ForbiddenError, ValidationError } from "@/lib/errors";
import { t } from "@/lib/i18n/service-translations";
import type { ServerBillingInput, ServerBillingValues } from "./billing";
import { serverPolicyTagSchema, type CreateServerInput, type CreateServerPayload } from "./schema";
import type { ProfileSession } from "./service-internals";
import { probeEndpointWhere, type ServerProfileRecord } from "./service-profile-includes";

export type CreateProfileInput = CreateServerInput & { billing?: ServerBillingInput };

export type UpdateServerInput = Partial<CreateProfileInput> & {
  enabled?: boolean;
  repairStoragePath?: boolean;
  removeSshCredential?: boolean;
  windowsSftpEnabled?: boolean;
  windowsSftpPort?: number;
  windowsSftpUsername?: string;
  windowsSftpPassword?: string;
  windowsSftpPath?: string;
};

export type ProfileCreate<OS extends CreateServerPayload["operatingSystem"]> =
  Extract<CreateServerPayload, { operatingSystem: OS }> & { policyTags: string[]; billing: ServerBillingValues };

/** Both platform writers use the same scoped snapshot and validated patch. */
export type ProfileUpdate = {
  current: ServerProfileRecord;
  input: UpdateServerInput;
  session: TeamSession | null | undefined;
  billing: ServerBillingValues;
  reconfigureAgent: boolean;
};

/** Recheck both the snapshot's exact owner and the actor's current manage scope at write time. */
export function profileUpdateWhere(current: ServerProfileRecord, session?: TeamSession | null) {
  return {
    ...probeEndpointWhere(current, current.enabled),
    directGatewayKeyVersion: current.directGatewayKeyVersion,
    directGatewayDesiredEnabled: current.directGatewayDesiredEnabled,
    ...(session && { AND: serverProfileTeamWhere(session) }),
  };
}

/** Only administrators may change policy tags. Omission preserves the stored tags. */
export function resolveAuthorizedPolicyTags(
  inputPolicyTags: readonly string[] | undefined,
  currentPolicyTags: readonly string[],
  session: Pick<ProfileSession, "roles"> | null | undefined,
): string[] | undefined {
  if (inputPolicyTags === undefined) return undefined;
  const parsed = zPolicyTags(inputPolicyTags);
  const same =
    parsed.length === currentPolicyTags.length &&
    parsed.every((tag, idx) => tag === currentPolicyTags[idx]);
  if (same) return parsed;
  if (session && !isGlobalTeamManager({ roles: session.roles ?? [] } as TeamSession)) {
    throw new ForbiddenError(t("backend.server.policyTagsAdminOnly"));
  }
  return parsed;
}

function zPolicyTags(raw: readonly string[]): string[] {
  const seen = new Set<string>();
  const normalized: string[] = [];
  for (const item of raw) {
    const result = serverPolicyTagSchema.safeParse(item);
    if (!result.success) {
      throw new ValidationError(result.error.issues[0]?.message ?? "Invalid policy tag");
    }
    if (!seen.has(result.data)) {
      seen.add(result.data);
      normalized.push(result.data);
    }
  }
  if (normalized.length > MAX_SERVER_POLICY_TAGS) {
    throw new ValidationError(t("backend.server.policyTagsTooMany", { max: MAX_SERVER_POLICY_TAGS }));
  }
  return normalized;
}
