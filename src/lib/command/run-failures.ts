import { sessionHasPermission } from "@/lib/auth/authorization";
import { rawServerScope, type TeamSession } from "@/lib/auth/team-scope";
import { maskSecretsOnly } from "./output-masker";
import { localizePlatformNotices } from "./platform-notices";
import { prisma } from "@/lib/db";
import { getServerLocale } from "@/lib/i18n/server-locale-cookie";

type Failure = {
  commandRequestId: string;
  serverName: string;
  exitCode: number | null;
  stderr: string | null;
};

/** Limit the read to one visible failure per request. The task's current creator may
 * differ from the author of the command whose output we are about to show. */
export async function firstRunFailures(ids: string[], session: TeamSession) {
  const failures = new Map<string, Failure>();
  if (!ids.length || !sessionHasPermission(session, "server:read") || !sessionHasPermission(session, "command:read")) return failures;
  const canApprove = sessionHasPermission(session, "command:approve");
  const rows = await prisma.$queryRaw<Failure[]>`
    SELECT DISTINCT ON (t."commandRequestId") t."commandRequestId", s.name AS "serverName",
      t."exitCode", left(t.stderr, 2048) AS stderr
    FROM command_targets t
    JOIN servers s ON s.id = t."serverId"
    JOIN command_requests r ON r.id = t."commandRequestId"
    WHERE t."commandRequestId" = ANY(${ids}::text[]) AND t.status = 'FAILED'
      AND s."teamId" IS NOT DISTINCT FROM r."teamId"
      AND (${rawServerScope(session, "canRead")})
      AND (${canApprove} OR r."requesterId" = ${session.userId})
    ORDER BY t."commandRequestId", t."dispatchOrder", t.id
  `;
  const locale = await getServerLocale();
  for (const row of rows) {
    const line = localizePlatformNotices(maskSecretsOnly(row.stderr)?.trim().split(/[\r\n]/, 1)[0] ?? null, locale);
    const chars = Array.from(line ?? "");
    const stderr = chars.length > 160 ? chars.slice(0, 160).join("") + "…" : line || null;
    failures.set(row.commandRequestId, { ...row, stderr });
  }
  return failures;
}
