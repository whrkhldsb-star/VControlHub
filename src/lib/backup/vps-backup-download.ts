import { open } from "node:fs/promises";
import type { VpsBackupRecord } from "@prisma/client";
import { prisma } from "@/lib/db";
import { NotFoundError, ValidationError } from "@/lib/errors";
import { nodeStreamToWeb } from "@/lib/http/node-to-web-stream";
import { apiCopy } from "@/lib/i18n/api-copy";
import { getServerLocale } from "@/lib/i18n/server-locale-cookie";
import { t } from "@/lib/i18n/service-translations";
import { createLogger } from "@/lib/logging";
import { matchesUnversionedReceipt, openVpsOffsiteReceipt, type VpsOffsiteReceipt } from "./vps-offsite-receipt";
import { vpsBackupArtifactExtension } from "./vps-backup-presets";
import { resolveVpsBackupFilePath } from "./vps-backup-service";

const logger = createLogger("api:servers:vps-backup:download");

/** Use only the recorded destination and object version if the local archive is missing. */
async function streamOffsiteFallback(
  record: VpsOffsiteReceipt & Pick<VpsBackupRecord, "offsiteKey" | "checksumSha256">,
) {
  const { offsiteKey } = record;
  if (!offsiteKey || !record.offsiteDestination) return null;
  try {
    const receipt = await openVpsOffsiteReceipt(record);
    if (!receipt) return null;
    const object = await receipt.client.getObject(offsiteKey, receipt.versionId);
    if (!object) return null;
    if (!receipt.versionId && !matchesUnversionedReceipt(record, object)) {
      await object.body.cancel();
      return null;
    }

    logger.info("serving VPS backup from offsite fallback", { offsiteKey });
    return object;
  } catch (err) {
    logger.error("offsite fallback download failed", {
      error: err instanceof Error ? err.message : String(err),
      offsiteKey,
    });
    return null;
  }
}

export async function openVpsBackupDownload(serverId: string, recordId: string) {
  const record = await prisma.vpsBackupRecord.findFirst({
    where: { id: recordId, serverId },
    select: {
      localPath: true, fileSize: true, backupType: true, status: true, checksumSha256: true,
      offsiteKey: true, offsiteDestination: true, offsiteVersionId: true, offsiteSize: true, offsiteUploadedAt: true,
      offsiteEtag: true, offsiteModifiedAt: true,
    },
  });
  if (!record) throw new NotFoundError(apiCopy("apiCopy.record.not.found.60de363f"));
  const locale = await getServerLocale();
  if (record.status !== "COMPLETED" || (!record.localPath && !record.offsiteKey)) {
    throw new ValidationError(t("vpsBackupApi.errorNotCompleted", locale));
  }

  const filename = `${record.backupType}-${recordId}.${vpsBackupArtifactExtension(record.backupType)}`;
  if (record.localPath) {
    try {
      const file = await open(resolveVpsBackupFilePath(record.localPath), "r");
      const stat = await file.stat().catch(async error => { await file.close(); throw error; });
      if (!stat.isFile() || (record.fileSize != null && record.fileSize !== String(stat.size))) {
        await file.close();
        throw new Error("Local VPS backup does not match its recorded size");
      }
      // A cancelled download must release the file descriptor.
      return { body: nodeStreamToWeb(file.createReadStream()), filename, size: stat.size, offsite: false };
    } catch (error) {
      logger.warn("local VPS backup file unavailable; attempting offsite fallback", {
        recordId, error: error instanceof Error ? error.message : String(error),
      });
    }
  }
  const remote = await streamOffsiteFallback(record);
  if (!remote) throw new NotFoundError(t("vpsBackupApi.errorFileNotFound", locale));
  return { body: remote.body, filename, size: remote.size || undefined, offsite: true };
}
