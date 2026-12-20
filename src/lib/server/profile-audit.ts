import { Prisma, type Server } from "@prisma/client";
import { billingFormValues, toServerBillingDto } from "./billing-form";

/** A setting's value as the edit form shows it. */
export type ServerAuditValue = string | number | boolean | string[] | null;

/**
 * One line of a `server.update` audit entry: a setting with its value before and after the save, or a credential
 * that was replaced or cleared. A credential's value is never recorded.
 */
export type ServerProfileChange =
  | { before: ServerAuditValue; after: ServerAuditValue }
  | { credential: "replaced" | "cleared" };

export type ServerProfileChanges = Record<string, ServerProfileChange>;

type StorageSetting = readonly [field: string, before: ServerAuditValue, after: ServerAuditValue];

const text = (value: unknown) => (typeof value === "string" && value !== "" ? value : null);
const flag = (value: unknown) => (typeof value === "boolean" ? value : null);
const count = (value: unknown) => (typeof value === "number" ? value : null);
const list = (value: unknown) => (Array.isArray(value) ? value.map(String) : []);
const amount = (value: unknown) => value === null || value === undefined || value === ""
  ? null : new Prisma.Decimal(value as Prisma.Decimal.Value).toFixed(2);

/** The columns the edit form writes, under the names the audit page labels them by. */
const SETTINGS = {
  name: text, host: text, port: count, username: text, description: text, tags: list, policyTags: list,
  enabled: flag, connectionType: text, managementMode: text, syncTargetAuth: text, hostKeySha256: text,
  rdpDomain: text, rdpIgnoreCertificate: flag, rdpCertificateSha256: text,
  costAutoSync: flag, costMonthlyAmount: amount, costCurrency: text, costProvider: text,
} satisfies Partial<Record<keyof Server, (value: unknown) => ServerAuditValue>>;

/** Billing columns, read as the form's day, GiB and counting mode. */
const BILLING = { expiresAt: "expiresOn", trafficQuotaBytes: "trafficQuotaGb", trafficQuotaMode: "trafficQuotaMode" } as const;

type Snapshot = Pick<Server, "operatingSystem" | "password" | "sshKeyId" | "rdpPassword" | "agentTokenHash"
  | keyof typeof SETTINGS | keyof typeof BILLING>;

/** Secrets, and the key reference that stands for one: only whether each was replaced or cleared is recorded. */
function credentialFields(operatingSystem: string): Record<string, string> {
  // A Windows server keeps its SFTP password in the column a Linux server keeps its SSH password in.
  return {
    password: operatingSystem === "WINDOWS" ? "windowsSftpPassword" : "password",
    sshKeyId: "sshKey", rdpPassword: "rdpPassword", agentTokenHash: "agentToken",
  };
}

function billingView(row: Pick<Server, keyof typeof BILLING>) {
  const form = billingFormValues(toServerBillingDto(row));
  return {
    expiresOn: form.expiresOn || null,
    trafficQuotaGb: form.trafficQuotaGb ? Number(form.trafficQuotaGb) : null,
    trafficQuotaMode: form.trafficQuotaMode,
  };
}

function sameValue(a: ServerAuditValue, b: ServerAuditValue) {
  return Array.isArray(a) && Array.isArray(b) ? a.length === b.length && a.every((item, i) => item === b[i]) : a === b;
}

/**
 * What an update changes: each column it writes, compared with the snapshot the update was checked against. The
 * edit form sends every field back on each save, password boxes left blank included, so a list of what was
 * submitted made a description edit read as a password change. A column written back as it was is not listed.
 * `storage` adds the settings kept on the bound storage node, such as its directory, as [field, before, after].
 */
export function serverProfileChanges(
  current: Snapshot,
  written: Readonly<Record<string, unknown>>,
  storage: readonly StorageSetting[] = [],
): ServerProfileChanges {
  const changes: ServerProfileChanges = {};
  for (const [column, field] of Object.entries(credentialFields(current.operatingSystem))) {
    const after = written[column];
    if (after === undefined) continue;
    const before = current[column as keyof Snapshot] ?? null;
    if (after !== before) changes[field] = { credential: after === null ? "cleared" : "replaced" };
  }
  const record = (field: string, before: ServerAuditValue, after: ServerAuditValue) => {
    if (!sameValue(before, after)) changes[field] = { before, after };
  };
  for (const [column, read] of Object.entries(SETTINGS)) {
    if (written[column] !== undefined) record(column, read(current[column as keyof Snapshot]), read(written[column]));
  }
  const billingBefore = billingView(current);
  const billingAfter = billingView({
    expiresAt: written.expiresAt === undefined ? current.expiresAt : written.expiresAt as Date | null,
    trafficQuotaBytes: written.trafficQuotaBytes === undefined ? current.trafficQuotaBytes : written.trafficQuotaBytes as bigint | null,
    trafficQuotaMode: written.trafficQuotaMode === undefined ? current.trafficQuotaMode : String(written.trafficQuotaMode),
  });
  for (const [column, field] of Object.entries(BILLING)) {
    if (written[column] !== undefined) record(field, billingBefore[field], billingAfter[field]);
  }
  for (const [field, before, after] of storage) record(field, before, after);
  return changes;
}

type SftpDrive = { port: number | null; username: string | null; basePath: string };

/** A Windows server's SFTP drive as its edit form shows it, when the save configured one. */
export function windowsSftpChanges(existing: SftpDrive | null, next: Omit<SftpDrive, "port"> & { port: number } | null): StorageSetting[] {
  if (!next) return [];
  return [
    ["windowsSftpEnabled", Boolean(existing), true],
    ["windowsSftpPort", existing ? existing.port ?? 22 : null, next.port],
    ["windowsSftpUsername", existing?.username || null, next.username || null],
    ["windowsSftpPath", existing?.basePath || null, next.basePath || null],
  ];
}
