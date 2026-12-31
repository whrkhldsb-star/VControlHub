import { createHash } from "node:crypto";
import { z } from "zod";

import { auditUserAction } from "@/lib/auth/audit-log";
import type { TeamSession } from "@/lib/auth/team-scope";
import { prisma } from "@/lib/db";
import { publicOffsiteEndpoint } from "@/lib/settings/bindings";
import type { OffsiteConfig } from "@/lib/settings/offsite-schema";
import { latestVerifiedOffsiteCopy } from "./offsite-retention";
import { offsiteUsage } from "./offsite-usage";
import { offsiteProblems, type OffsiteTest } from "./offsite-status";
import { platformOffsiteDestination } from "./service-types";

const action = "backup.offsite.test";
const testResult = z.discriminatedUnion("kind", [
  z.object({ kind: z.literal("ok"), latencyMs: z.number() }),
  z.object({ kind: z.literal("config_invalid") }),
  z.object({ kind: z.literal("s3_error"), problem: z.enum(offsiteProblems) }),
]);

// Bind the test to the configuration actually probed. Never save credentials or an S3 response in the audit log.
export function offsiteTestTarget(config: OffsiteConfig) {
  const fields = [publicOffsiteEndpoint(config.endpoint), config.bucket, config.pathPrefix, config.region, config.provider];
  return createHash("sha256").update(JSON.stringify(fields)).digest("hex");
}

export async function recordOffsiteTest(userId: string, target: string, result: z.infer<typeof testResult>) {
  await auditUserAction(userId, action, { target, ...result }, result.kind === "ok" ? "INFO" : "WARNING", null);
}

export async function offsiteHistory(config: OffsiteConfig, session?: TeamSession) {
  const endpoint = publicOffsiteEndpoint(config.endpoint);
  const configured = endpoint && config.bucket && config.pathPrefix;
  const [audit, verifiedAt, usage] = await Promise.all([
    prisma.auditLog.findFirst({
      where: { action, teamId: null, detail: { path: ["target"], equals: offsiteTestTarget(config) } },
      orderBy: [{ createdAt: "desc" }, { id: "desc" }],
      select: { createdAt: true, detail: true },
    }),
    configured
      ? latestVerifiedOffsiteCopy(platformOffsiteDestination(config), config.pathPrefix)
      : null,
    configured && session ? offsiteUsage(session, config) : null,
  ]);
  const parsed = testResult.safeParse(audit?.detail);
  const lastTest: OffsiteTest | null = audit && parsed.success ? { ...parsed.data, time: audit.createdAt.toISOString() } : null;
  return { endpoint, verifiedAt, lastTest, usage };
}
