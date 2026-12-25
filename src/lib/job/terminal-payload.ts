import { JobStatus, Prisma } from "@prisma/client";

import { prisma } from "@/lib/db";
import { isRecord } from "@/lib/type-guards";
import { QUICK_SERVICE_JOB_TYPE } from "./quick-service-target";

/**
 * Whether an environment variable holds a secret, by its name. Names ending in PASSWORD, TOKEN, SECRET or KEY
 * were the only ones: MYSQL_PASS, ADMIN_PASSWD, DB_PWD or SMTP_CREDENTIALS were kept in job payloads and left
 * out of the install notice. BYPASS (a proxy's exclusions) is not a password.
 */
export function isSecretEnvKey(key: string): boolean {
  if (/^(PUID|PGID|UMASK|DB_HOSTNAME|PGSSLMODE|DOCKER_ENABLE_SECURITY)$/i.test(key)) return false;
  return /(PASSWORD|PASSWD|(?<!BY)PASS|PWD|TOKEN|SECRET|KEY|CREDENTIALS?)$/i.test(key);
}

const TERMINAL_JOB_STATUSES: ReadonlyArray<JobStatus> = [
  JobStatus.COMPLETED,
  JobStatus.FAILED,
  JobStatus.CANCELLED,
];

export function redactQuickServiceJobPayload(
  rawPayload: unknown,
): { changed: boolean; payload: Prisma.InputJsonValue } | null {
  if (!isRecord(rawPayload)) return null;
  const payload = { ...rawPayload } as Record<string, unknown>;
  let changed = false;
  if ("installNoticeCredentials" in payload) {
    delete payload.installNoticeCredentials;
    changed = true;
  }
  if (isRecord(payload.template)) {
    const template = { ...payload.template } as Record<string, unknown>;
    if (isRecord(template.envJson)) {
      const envJson = { ...(template.envJson as Record<string, unknown>) };
      for (const key of Object.keys(envJson)) {
        if (isSecretEnvKey(key) && envJson[key] !== "[redacted]") {
          envJson[key] = "[redacted]";
          changed = true;
        }
      }
      template.envJson = envJson;
    }
    if (typeof template.initialPassword === "string" && template.initialPassword !== "[redacted]") {
      template.initialPassword = "[redacted]";
      changed = true;
    }
    payload.template = template;
  }
  return { changed, payload: payload as Prisma.InputJsonValue };
}

/**
 * Redact install secrets from a QuickService durable `Job.payload` once the
 * job has reached a terminal state (COMPLETED, FAILED, CANCELLED). Never scrubs
 * PENDING (requeued retries still need their install credentials) or RUNNING.
 *
 * Propagates database write errors so callers executing inside a terminal
 * transition transaction roll back instead of committing plaintext secrets.
 */
export async function scrubQuickServiceJobPayloadSecrets(
  jobId: string,
  db: Pick<Prisma.TransactionClient, "job"> = prisma,
): Promise<boolean> {
  const job = await db.job.findUnique({
    where: { id: jobId },
    select: { type: true, payload: true, status: true },
  });
  if (!job || job.type !== QUICK_SERVICE_JOB_TYPE || !TERMINAL_JOB_STATUSES.includes(job.status)) {
    return false;
  }
  const redacted = redactQuickServiceJobPayload(job.payload);
  if (!redacted?.changed) return false;
  const updated = await db.job.updateMany({
    where: { id: jobId, status: { in: [...TERMINAL_JOB_STATUSES] } },
    data: { payload: redacted.payload },
  });
  return updated.count > 0;
}
