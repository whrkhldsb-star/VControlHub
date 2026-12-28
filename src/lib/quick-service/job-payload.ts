import type { Prisma } from "@prisma/client";
import { decryptJsonCredentials } from "@/lib/crypto/json-credentials";
import { toJsonValue } from "@/lib/db/json";
import { encodeStructuredMessage } from "@/lib/i18n/structured-message";
import { HUB_HOST_INSTANCE_KEY, quickServiceJobServerId } from "@/lib/job/quick-service-target";
import { isRecord } from "@/lib/type-guards";
import type { QuickServiceCredential } from "./install-notice";
import type { ServiceTemplate } from "./types";

type QuickServiceInstallJobPayload = {
  action: "install";
  slug: string;
  template: ServiceTemplate;
  revision?: string;
  customPort?: number;
  /** "hub-host" or Server.id */
  instanceKey?: string;
  serverId?: string | null;
  installNoticeCredentials?: QuickServiceCredential[];
  installNoticeNotes?: string[];
};

type QuickServiceExistingJobPayload = {
  action: "start" | "stop" | "sync" | "update" | "reset_credentials" | "uninstall";
  slug: string;
  instanceKey?: string;
  serverId?: string | null;
  deleteVolumes?: boolean;
};

export type QuickServiceJobPayload = (QuickServiceInstallJobPayload | QuickServiceExistingJobPayload) & {
  apiTokenId?: string;
  endpointFingerprint?: string;
};

export function queuedPayload(payload: QuickServiceJobPayload) {
  if (payload.action !== "install") return toJsonValue(payload);
  // A community template can put credentials under any environment name or in its command.
  const { template, installNoticeCredentials, installNoticeNotes, ...identity } = payload;
  return toJsonValue({ ...identity, secrets: { template, installNoticeCredentials, installNoticeNotes } });
}

function parseString(value: unknown, label: string) {
  if (typeof value !== "string" || !value.trim()) throw new Error(`QuickService task missing ${label}`);
  return value.trim();
}

function parseTemplate(value: unknown): ServiceTemplate {
  if (!isRecord(value)) throw new Error("QuickService install task missing template");
  return value as unknown as ServiceTemplate;
}

function parseCredentials(value: unknown): QuickServiceCredential[] | undefined {
  if (!Array.isArray(value)) return undefined;
  return value.filter((item): item is QuickServiceCredential => isRecord(item) && typeof item.label === "string" && typeof item.value === "string");
}

function parseNotes(value: unknown): string[] | undefined {
  if (!Array.isArray(value)) return undefined;
  return value.filter((item): item is string => typeof item === "string");
}

/** The enqueue and recovery checks need only the public identity of the operation. */
export function parseOperation(payload: Prisma.JsonObject) {
  const action = parseString(payload.action, "action");
  const slug = parseString(payload.slug, "service identifier");
  const binding = {
    ...(payload.endpointFingerprint !== undefined && { endpointFingerprint: parseString(payload.endpointFingerprint, "endpoint fingerprint") }),
    ...(payload.apiTokenId !== undefined && { apiTokenId: parseString(payload.apiTokenId, "API token id") }),
  };

  const instanceKey = typeof payload.instanceKey === "string" && payload.instanceKey.trim()
    ? payload.instanceKey.trim()
    : HUB_HOST_INSTANCE_KEY;
  const serverId = quickServiceJobServerId(payload);

  if (action === "install") {
    const customPort = typeof payload.customPort === "number" && Number.isInteger(payload.customPort) ? payload.customPort : undefined;
    return {
      ...binding,
      action,
      slug,
      ...(typeof payload.revision === "string" && { revision: payload.revision }),
      customPort,
      instanceKey,
      serverId,
    } as const;
  }

  if (action === "start" || action === "stop" || action === "sync" || action === "update" || action === "reset_credentials" || action === "uninstall") {
    return {
      ...binding,
      action,
      slug,
      instanceKey,
      serverId,
      deleteVolumes: typeof payload.deleteVolumes === "boolean" ? payload.deleteVolumes : undefined,
    } as const;
  }

  throw new Error(`Unsupported QuickService action: ${action}`);
}

export function parseQuickServiceJobPayload(payload: Prisma.JsonValue): QuickServiceJobPayload {
  if (!isRecord(payload)) throw new Error("QuickService task payload invalid");
  const operation = parseOperation(payload);
  if (operation.action !== "install") return operation;
  // compat(remove by 2027-03-31): installs already queued at upgrade carry these fields directly.
  const install = payload.secrets === undefined ? payload
    : decryptJsonCredentials<Record<string, unknown>>(parseString(payload.secrets, "secrets"), encodeStructuredMessage({ code: "backend.crypto.storedSecretUnreadable" }));
  return {
    ...operation,
    template: parseTemplate(install.template),
    installNoticeCredentials: parseCredentials(install.installNoticeCredentials),
    installNoticeNotes: parseNotes(install.installNoticeNotes),
  };
}
