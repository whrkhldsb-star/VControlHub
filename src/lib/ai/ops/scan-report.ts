import { prisma } from "@/lib/db";
import { providerConfigurationVersion } from "./provider-binding";
import type { AiOpsLogRecord } from "./types";

export const analysisMarker = "\nproviderAnalysis:\n";

export function readScanAnalysis({ notes, providerHealth }: Pick<AiOpsLogRecord, "notes" | "providerHealth">) {
  if (!notes || (providerHealth && providerHealth.state !== "success")) return null;
  // The operator can put arbitrary lines in the preamble. New scans record the
  // exact response length so even a marker in the response is unambiguous.
  if (providerHealth?.analysisLength) return notes.slice(-providerHealth.analysisLength);
  const report = notes.lastIndexOf("\nactions=");
  const marker = notes.indexOf(analysisMarker, Math.max(0, report));
  return marker < 0 ? null : notes.slice(marker + analysisMarker.length).trim() || null;
}

export async function restoreScanProviders(records: AiOpsLogRecord[]) {
  const missing = records.filter(({ providerId, providerHealth }) =>
    providerId && providerHealth?.state === "success" && !providerHealth.model);
  if (!missing.length) return;
  // Old reports contain only the configuration version. Never attribute an
  // earlier reply to the model selected after the scan.
  const rows = await prisma.aiProvider.findMany({
    where: { id: { in: missing.flatMap(({ providerId }) => providerId ? [providerId] : []) } },
    select: { id: true, createdBy: true, type: true, name: true, defaultModel: true, baseUrl: true, apiKey: true, updatedAt: true },
  });
  for (const row of rows) {
    const version = providerConfigurationVersion(row);
    for (const { providerId, providerHealth: health } of missing) {
      if (providerId !== row.id || !health) continue;
      if (health.configurationVersion === version || health.configurationVersion === row.updatedAt.toISOString()) {
        health.providerName = row.name;
        health.model = row.defaultModel;
      }
    }
  }
}
