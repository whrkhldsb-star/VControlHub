import { z } from "zod";
import { isGlobalTeamManager } from "@/lib/auth/team-scope";
import type { SessionPayload } from "@/lib/auth/session";
import { ValidationError } from "@/lib/errors";
import type { TFn } from "@/lib/i18n/translations";
import { billingInputFromForm } from "@/lib/server/billing";
import { findProfileCustomer } from "@/lib/server/profile-management";
import { SERVER_SYNC_TARGET_AUTH_VALUES } from "@/lib/sync/target-auth";

const text = z.string().optional();
const checkbox = z.literal("on").optional();
export const profileSchema = z.object({
  name: z.string(), host: z.string(), port: text, username: text, description: text,
  operatingSystem: z.enum(["LINUX", "WINDOWS"]).default("LINUX"),
  connectionType: z.enum(["PASSWORD", "SSH_KEY"]).optional(),
  managementMode: z.enum(["DIRECT", "AGENT"]).default("DIRECT"),
  targetTeamId: text, password: text, sshKeyId: text, policyTags: text, tags: text,
  approvedHostKeySha256: text, saveAsDraftOnConnectionFailure: checkbox,
  storagePath: text, repairStoragePath: checkbox, removeSshCredential: checkbox,
  syncTargetAuth: z.enum(SERVER_SYNC_TARGET_AUTH_VALUES).optional().catch(undefined),
  enableDirectGateway: checkbox, directGatewayDomain: text,
  directGatewayProtocol: z.enum(["http", "https"]).default("http"),
  rdpPassword: text, rdpDomain: text, rdpIgnoreCertificate: checkbox, rdpCertificateSha256: text,
  windowsSftpEnabled: checkbox, windowsSftpPort: text, windowsSftpUsername: text,
  windowsSftpPassword: text, windowsSftpPath: text,
  costAutoSync: checkbox, costMonthlyAmount: text, costProvider: text,
  costCurrency: z.enum(["CNY", "USD", "EUR", "JPY", "HKD"]).default("CNY"),
  expiresOn: text, trafficQuotaGb: text, trafficQuotaMode: text,
});

type Profile = z.infer<typeof profileSchema>;

// Only administrators in the all-customers view can choose a customer in the form.
export async function createTarget(actor: SessionPayload, targetTeamId: string | undefined, tr: TFn) {
  if (actor.currentTeamId || !isGlobalTeamManager(actor)) return actor;
  const chosen = targetTeamId?.trim();
  if (!chosen) throw new ValidationError(tr("serversPage.action.createCustomerRequired"));
  const customer = await findProfileCustomer(chosen);
  if (!customer) throw new ValidationError(tr("serversPage.action.createCustomerNotFound"));
  return { ...actor, currentTeamId: customer.id };
}

function parseTags(raw = "") {
  return raw.split(",").map((tag) => tag.trim()).filter(Boolean);
}

export function profileBilling(body: Profile) {
  const form = new FormData();
  for (const [key, value] of Object.entries(body)) {
    if (value !== undefined) form.set(key, value);
  }
  return billingInputFromForm(form) ?? undefined;
}

function profileFields(body: Profile, session: SessionPayload) {
  return {
    name: body.name,
    host: body.host,
    description: body.description ?? "",
    tags: parseTags(body.tags),
    ...(isGlobalTeamManager(session) && body.policyTags !== undefined
      ? { policyTags: parseTags(body.policyTags).map((tag) => tag.toLowerCase()) } : {}),
    managementMode: body.managementMode,
    approvedHostKeySha256: body.approvedHostKeySha256 || undefined,
    costAutoSync: body.costAutoSync === "on",
    costMonthlyAmount: body.costMonthlyAmount ?? "",
    costCurrency: body.costCurrency,
    costProvider: body.costProvider ?? "",
  };
}

function windowsFields(body: Profile, session: SessionPayload) {
  return {
    ...profileFields(body, session),
    operatingSystem: "WINDOWS" as const,
    port: Number(body.port ?? 3389),
    username: body.username ?? "",
    rdpDomain: body.rdpDomain ?? "",
    rdpIgnoreCertificate: body.rdpIgnoreCertificate === "on",
    rdpCertificateSha256: body.rdpCertificateSha256 ?? "",
    windowsSftpEnabled: body.windowsSftpEnabled === "on",
    windowsSftpPort: Number(body.windowsSftpPort ?? 22),
    windowsSftpPassword: body.windowsSftpPassword || undefined,
    windowsSftpPath: body.windowsSftpPath ?? "",
  };
}

function linuxFields(body: Profile, session: SessionPayload) {
  return {
    ...profileFields(body, session),
    port: Number(body.port ?? 22),
    username: body.username || undefined,
    ...(body.syncTargetAuth ? { syncTargetAuth: body.syncTargetAuth } : {}),
  };
}

export function newProfile(body: Profile, session: SessionPayload) {
  const billing = profileBilling(body);
  if (body.operatingSystem === "WINDOWS") {
    return {
      ...windowsFields(body, session), billing,
      rdpPassword: body.rdpPassword ?? "",
      windowsSftpUsername: body.windowsSftpUsername || undefined,
    };
  }
  return {
    ...linuxFields(body, session), billing,
    connectionType: body.connectionType ?? "SSH_KEY" as const,
    sshKeyId: body.sshKeyId || undefined,
    password: body.password || undefined,
    enableDirectGateway: body.enableDirectGateway === "on",
    directGatewayProtocol: body.directGatewayProtocol,
    directGatewayDomain: body.directGatewayDomain?.trim() || undefined,
    storagePath: body.storagePath?.trim() || undefined,
    saveAsDraftOnConnectionFailure: body.saveAsDraftOnConnectionFailure === "on",
  };
}

export function profileChanges(body: Profile, session: SessionPayload) {
  if (body.operatingSystem === "WINDOWS") {
    return {
      ...windowsFields(body, session),
      rdpPassword: body.rdpPassword || undefined,
      windowsSftpUsername: body.windowsSftpUsername ?? "",
    };
  }
  const connectionType = body.connectionType ?? "PASSWORD";
  const storagePath = body.storagePath?.trim();
  return {
    ...linuxFields(body, session),
    connectionType,
    sshKeyId: connectionType === "SSH_KEY" ? body.sshKeyId || undefined : undefined,
    password: connectionType === "PASSWORD" ? body.password || undefined : undefined,
    ...(storagePath ? { storagePath } : {}),
    repairStoragePath: body.repairStoragePath === "on",
    removeSshCredential: body.removeSshCredential === "on",
  };
}
