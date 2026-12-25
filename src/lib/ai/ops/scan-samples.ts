import { sessionHasPermission } from "@/lib/auth/authorization";
import type { SessionPayload } from "@/lib/auth/session";
import { serverTeamWhere } from "@/lib/auth/team-scope";
import { prisma } from "@/lib/db";
import type { AiOpsLogRecord } from "./types";

// Scan totals are platform-wide. Server details follow the reader's live
// inventory scope even for a log captured before an access change.
export async function restrictScanSamples(records: Pick<AiOpsLogRecord, "findings">[], session?: SessionPayload) {
  const findings = records.flatMap((record) => record.findings).filter((finding) => finding.samples?.length);
  if (!findings.length) return;
  const allowed = new Set<string>();
  if (session && sessionHasPermission(session, "server:read")) {
    const ids = new Set(findings.flatMap((finding) => finding.samples!.map((sample) => sample.serverId)));
    const servers = await prisma.server.findMany({
      where: { ...serverTeamWhere(session, "read"), id: { in: [...ids] } },
      select: { id: true },
    });
    for (const { id } of servers) allowed.add(id);
  }
  for (const finding of findings) {
    finding.samples = finding.samples!.filter((sample) => allowed.has(sample.serverId));
  }
}
