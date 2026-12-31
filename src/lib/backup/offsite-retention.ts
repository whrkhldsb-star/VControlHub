/**
 * Offsite retention applies to managed copies, even when the S3 prefix is shared.
 */
import { createHash } from "node:crypto";
import { escapeLikeLiteral } from "@/lib/db/like-pattern";
import { assertDeletableObjectKey, isUploadedObject, offsiteDestination, S3Client, type S3Object, validateOffsiteConfigForUse } from "@/lib/offsite";
import { prisma } from "@/lib/db";
import { createLogger } from "@/lib/logging";
import { loadOffsiteConfig } from "@/lib/settings/offsite";

import type { Prisma } from "@prisma/client";
import { z } from "zod";

import { platformOffsiteDestination } from "./service-types";
import { PLATFORM_RECEIPT_PREFIX } from "@/lib/settings/internal-keys";

const logger = createLogger("offsite-retention");

export type OffsitePruneSummary = {
  enabled: boolean;
  skipped?: string;
  listed: number;
  deleted: number;
  deletedVersions: number;
  hiddenCurrent: number;
  errorCount: number;
  errors: string[];
  retentionDays: number;
  cutoffIso: string;
};
const receiptSchema = z.object({
  etag: z.string().optional(), modifiedAt: z.string().datetime().optional(), verifiedAt: z.string().datetime().optional(),
  destination: z.string(), key: z.string(), type: z.string(), versionId: z.string().nullable(), uploadedAt: z.string().datetime(),
});
type Receipt = z.infer<typeof receiptSchema> & { id: string; value: string };

async function* storedReceipts() {
  let after = "";
  for (;;) {
    const rows = await prisma.setting.findMany({ where: { key: { startsWith: PLATFORM_RECEIPT_PREFIX, gt: after } },
      select: { key: true, value: true }, orderBy: { key: "asc" }, take: 500 });
    yield* rows;
    if (rows.length < 500) break;
    after = rows[rows.length - 1]!.key;
  }
}

export async function latestVerifiedOffsiteCopy(destination: string, prefix: string) {
  let latest: Date | null = null;
  for await (const row of storedReceipts()) {
    const receipt = receiptSchema.parse(JSON.parse(row.value));
    if (receipt.destination !== destination || !receipt.key.startsWith(prefix)) continue;
    const verified = receipt.verifiedAt;
    if (verified && (!latest || Date.parse(verified) > latest.getTime())) latest = new Date(verified);
  }
  return latest;
}

async function platformReceipts(destination: string) {
  const bound = new Map<string, string>();
  const receipts: Receipt[] = [];
  for await (const row of storedReceipts()) {
    const receipt = receiptSchema.parse(JSON.parse(row.value));
    const id = row.key.slice(PLATFORM_RECEIPT_PREFIX.length);
    bound.set(id, receipt.key);
    if (receipt.destination === destination) receipts.push({ ...receipt, id, value: row.value });
  }
  const historical = await prisma.backupRecord.findMany({ where: { offsiteKey: { not: null } }, select: { id: true, offsiteKey: true, offsiteSize: true } });
  const sizes = new Map(historical.map(row => [row.id, row.offsiteSize]));
  const unbound = historical.flatMap((r) => r.offsiteKey && bound.get(r.id) !== r.offsiteKey ? [r.offsiteKey] : []);
  return { receipts, unbound, sizes };
}

async function expireReceipt(tx: Prisma.TransactionClient, receipt: Receipt) {
  const removed = await tx.setting.deleteMany({ where: { key: PLATFORM_RECEIPT_PREFIX + receipt.id, value: receipt.value } });
  if (removed.count) await tx.backupRecord.updateMany({ where: { id: receipt.id, offsiteKey: receipt.key },
    data: { offsiteKey: null, offsiteUploadedAt: null } });
  return removed.count;
}

const digest = (text: string) => createHash("sha256").update(text).digest("hex");

/** One pending deletion per object version and destination; an unversioned object has no version part. */
function intentKeyFor(target: string, key: string, versionId: string | null) {
  return target + "." + digest(key) + (versionId === null ? "" : "." + digest(versionId));
}

/** Whether a pending unversioned deletion still names exactly this object: an upload since then replaced it. */
function sameObject(intent: { sizeBytes: bigint | null; etag: string | null; lastModified: Date | null }, object: { size: number; etag: string; lastModified: string }) {
  return intent.sizeBytes === BigInt(object.size) && intent.etag === object.etag && intent.lastModified?.getTime() === Date.parse(object.lastModified);
}

type RetentionRun = {
  client: S3Client;
  target: string;
  destination: string;
  prefix: string;
  cutoff: Date;
  maxDeletes: number;
  signal?: AbortSignal;
  protectedObjects: Awaited<ReturnType<typeof newestOffsiteObjects>>;
  warn: (message: string, key: string, error: unknown) => void;
};

/** Retire expired versions first, retaining the receipts for objects that need a listing and an identity check. */
async function pruneVersions(run: RetentionRun, { receipts, sizes }: Awaited<ReturnType<typeof platformReceipts>>) {
  const { client, target, destination, prefix, cutoff, maxDeletes, signal, protectedObjects, warn } = run;
  let deleted = 0;
  const skippedKeys = new Set<string>();
  const managedKeys = new Map<string, { uploadedAt: Date; size?: string | null; etag?: string | null; modifiedAt?: Date | null }>();
  // The references to an object are expired in one committed transaction together with a durable intent. S3 is
  // called only after the commit, and the intent survives a failed or unacknowledged delete for the next run.
  const recordVersionIntent = (tx: Prisma.TransactionClient, key: string, versionId: string, backupRecordId: string) => {
    const intentKey = intentKeyFor(target, key, versionId);
    return tx.offsiteBackupPendingDeletion.upsert({
      where: { intentKey },
      create: { destination: target, intentKey, backupRecordId, objectKey: key, versionId },
      update: {},
      select: { id: true },
    });
  };
  const deleteVersion = async (intentId: string, key: string, versionId: string) => {
    signal?.throwIfAborted();
    const outcome = await client.deleteObject(key, versionId);
    await prisma.offsiteBackupPendingDeletion.deleteMany({ where: { id: intentId } });
    if (outcome === "deleted") deleted++;
  };

  // Finish version deletions whose references an earlier run expired before S3 failed or lost its answer.
  let afterVersion = "";
  while (deleted < maxDeletes) {
    const pending = await prisma.offsiteBackupPendingDeletion.findMany({
      where: { destination: target, versionId: { not: null }, intentKey: { gt: afterVersion } },
      select: { id: true, intentKey: true, objectKey: true, versionId: true }, orderBy: { intentKey: "asc" }, take: 100,
    });
    for (const intent of pending) {
      signal?.throwIfAborted();
      if (deleted >= maxDeletes) break;
      const key = intent.objectKey;
      const versionId = intent.versionId;
      // A key outside today's prefix waits for it to be configured again: nothing outside it is ever deleted.
      if (!key.startsWith(prefix) || versionId === null) continue;
      try {
        if (intent.intentKey !== intentKeyFor(target, key, versionId)) continue;
        assertDeletableObjectKey(key);
        if (protectedObjects.unversioned.has(key) || protectedObjects.versions.get(key)?.has(versionId)) {
          await prisma.offsiteBackupPendingDeletion.deleteMany({ where: { id: intent.id } });
        } else await deleteVersion(intent.id, key, versionId);
      } catch (error) { warn("pending offsite version prune failed", key, error); }
    }
    if (pending.length < 100) break;
    afterVersion = pending[pending.length - 1]!.intentKey;
  }

  const versionedKeys = new Set<string>();
  const plainReceipts = new Map<string, Receipt[]>();
  for (const receipt of receipts) {
    signal?.throwIfAborted();
    const { key, versionId } = receipt;
    if (!versionId) {
      const uploadedAt = new Date(receipt.uploadedAt);
      if (uploadedAt < cutoff) managedKeys.set(key, { uploadedAt, size: sizes.get(receipt.id), etag: receipt.etag, modifiedAt: receipt.modifiedAt ? new Date(receipt.modifiedAt) : null });
      else skippedKeys.add(key);
      const entries = plainReceipts.get(key) ?? [];
      entries.push(receipt);
      plainReceipts.set(key, entries);
      continue;
    }
    if (!key.startsWith(prefix) || protectedObjects.unversioned.has(key) || protectedObjects.versions.get(key)?.has(versionId)) continue;
    versionedKeys.add(key);
    if (deleted >= maxDeletes || new Date(receipt.uploadedAt) >= cutoff) continue;
    try {
      assertDeletableObjectKey(key);
      const intent = await prisma.$transaction(async (tx) =>
        await expireReceipt(tx, receipt) ? recordVersionIntent(tx, key, versionId, receipt.id) : null);
      if (intent) await deleteVersion(intent.id, key, versionId);
    } catch (error) { warn("platform backup version prune failed", key, error); }
  }
  let cursor: string | undefined;
  while (deleted < maxDeletes) {
    const rows: Array<{ id: string; offsiteKey: string | null; offsiteVersionId: string | null; offsiteUploadedAt: Date | null; offsiteSize: string | null; offsiteEtag: string | null; offsiteModifiedAt: Date | null }> = await prisma.vpsBackupRecord.findMany({
      where: { offsiteDestination: destination, offsiteKey: { startsWith: escapeLikeLiteral(prefix) }, offsiteUploadedAt: { lt: cutoff } },
      select: { id: true, offsiteKey: true, offsiteVersionId: true, offsiteUploadedAt: true, offsiteSize: true, offsiteEtag: true, offsiteModifiedAt: true }, orderBy: { id: "asc" }, take: 200,
      ...(cursor ? { cursor: { id: cursor }, skip: 1 } : {}),
    });
    for (const row of rows) {
      signal?.throwIfAborted();
      const key = row.offsiteKey;
      const version = row.offsiteVersionId;
      if (key && !version && row.offsiteUploadedAt) managedKeys.set(key, { uploadedAt: row.offsiteUploadedAt, size: row.offsiteSize, etag: row.offsiteEtag, modifiedAt: row.offsiteModifiedAt });
      if (!key || !version || protectedObjects.unversioned.has(key) || protectedObjects.versions.get(key)?.has(version) || deleted >= maxDeletes) continue;
      versionedKeys.add(key);
      try {
        assertDeletableObjectKey(key);
        if (!key.startsWith(prefix)) throw new Error("Object key outside the listed prefix");
        const intent = await prisma.$transaction(async tx => {
          const result = await tx.vpsBackupRecord.updateMany({
            where: { id: row.id, offsiteKey: key, offsiteVersionId: version, offsiteDestination: destination, offsiteUploadedAt: { lt: cutoff } },
            data: { offsiteKey: null, offsiteUploadedAt: null, offsiteVersionId: null, offsiteEtag: null, offsiteModifiedAt: null },
          });
          return result.count ? recordVersionIntent(tx, key, version, row.id) : null;
        });
        if (intent) await deleteVersion(intent.id, key, version);
      } catch (error) { warn("offsite version prune failed", key, error); }
    }
    if (rows.length < 200) break;
    cursor = rows[rows.length - 1]!.id;
  }
  return { deletedVersions: deleted, versionedKeys, skippedKeys, plainReceipts, managedKeys };
}

async function verifyPendingDeletions(run: RetentionRun, skippedKeys: Set<string>, deleted: number) {
  const { target, prefix, cutoff, maxDeletes, signal, client, protectedObjects, warn } = run;
  const verifiedIntents = new Set<string>();
  // Resume even if S3 no longer lists an object after an interrupted delete.
  // Page by intent (including past failed ones), rather than starving later keys.
  let after = "";
  while (deleted < maxDeletes) {
    const pending = await prisma.offsiteBackupPendingDeletion.findMany({
      where: { destination: target, versionId: null, intentKey: { gt: after } },
      select: { id: true, intentKey: true, objectKey: true, sizeBytes: true, etag: true, lastModified: true },
      orderBy: { intentKey: "asc" }, take: 100,
    });
    for (const row of pending) {
      signal?.throwIfAborted();
      const key = row.objectKey;
      try {
        if (row.intentKey !== intentKeyFor(target, key, null) || !key.startsWith(prefix)) continue;
        skippedKeys.add(key);
        // An intent without the object's identity cannot authorize a retry.
        const current = row.etag === null ? null : await client.headObject(key);
        if (!current || !sameObject(row, current) || Date.parse(current.lastModified) >= +cutoff ||
            protectedObjects.unversioned.has(key) || protectedObjects.versions.has(key)) {
          await prisma.offsiteBackupPendingDeletion.deleteMany({ where: { id: row.id } });
        } else {
          skippedKeys.delete(key);
          verifiedIntents.add(key);
        }
        // Matching intents still go through normal retention, including newest recovery protection.
      } catch (error) { warn("pending offsite prune failed", key, error); }
      if (deleted >= maxDeletes) break;
    }
    if (pending.length < 100) break;
    after = pending[pending.length - 1]!.intentKey;
  }
  return verifiedIntents;
}

export async function pruneOffsiteObjects(options?: {
  now?: Date;
  maxDeletes?: number;
  signal?: AbortSignal;
}): Promise<OffsitePruneSummary> {
  options?.signal?.throwIfAborted();
  const now = options?.now ?? new Date();
  const maxDeletes = options?.maxDeletes ?? 500;
  const config = await loadOffsiteConfig();
  if (!config.enabled) {
    return {
      enabled: false,
      skipped: "offsite disabled",
      listed: 0,
      deleted: 0, deletedVersions: 0, hiddenCurrent: 0,
      errorCount: 0,
      errors: [],
      retentionDays: config.retentionDays,
      cutoffIso: now.toISOString(),
    };
  }
  const issues = validateOffsiteConfigForUse(config);
  if (issues.length > 0) {
    return {
      enabled: true,
      skipped: issues.join("; "),
      listed: 0,
      deleted: 0, deletedVersions: 0, hiddenCurrent: 0,
      errorCount: 0,
      errors: [],
      retentionDays: config.retentionDays,
      cutoffIso: now.toISOString(),
    };
  }

  const retentionDays = Math.max(1, config.retentionDays);
  const cutoff = new Date(now.getTime() - retentionDays * 24 * 60 * 60 * 1000);
  const client = new S3Client({
    endpoint: config.endpoint,
    region: config.region,
    bucket: config.bucket,
    accessKeyId: config.accessKeyId,
    secretAccessKey: config.secretAccessKey,
  });

  const prefix = (config.pathPrefix || "vcontrolhub-backups/").replace(/\/?$/, "/");
  // The newest offsite copy of each kind is never pruned by age: if uploads
  // have been failing for longer than the window, age alone removed the last
  // copy there was.
  const destination = offsiteDestination(config);
  const platform = await platformReceipts(platformOffsiteDestination(config));
  const protectedObjects = await newestOffsiteObjects(destination, platform.receipts, platform.unbound);
  let listed = 0;
  let hiddenCurrent = 0;
  const errors: string[] = [];
  let errorCount = 0;
  const warn = (message: string, key: string, error: unknown) => {
    const reason = error instanceof Error ? error.message : String(error);
    errorCount++;
    if (errors.length < 20) errors.push(`${key}: ${reason.slice(0, 200)}`);
    logger.warn(message, { key, error: reason });
  };
  let token: string | undefined;
  // Disaster-recovery bundles (recovery/) are uploaded by a script and have no database row, so they were pruned by
  // age alone - the last one included. The newest of them is kept like the newest copy of every other kind.
  const recoveryPrefix = `${prefix}recovery/`;
  const recovery: S3Object[] = [];

  const target = digest(destination);
  const run = { client, target, destination, prefix, cutoff, maxDeletes, signal: options?.signal, protectedObjects, warn };
  const { deletedVersions, versionedKeys, skippedKeys, plainReceipts, managedKeys } = await pruneVersions(run, platform);
  let deleted = deletedVersions;

  const finish = async (object: S3Object, intentId: string) => {
    const { key, etag } = object;
    options?.signal?.throwIfAborted();
    assertDeletableObjectKey(key);
    const outcome = await client.deleteObject(key, null, etag);
    // A lost acknowledgement at either boundary leaves an idempotent retry.
    await prisma.offsiteBackupPendingDeletion.deleteMany({ where: { id: intentId } });
    if (outcome === "hidden") hiddenCurrent++;
    if (outcome !== "absent") deleted++;
    return outcome !== "absent";
  };
  const verifiedIntents = await verifyPendingDeletions(run, skippedKeys, deleted);

  const remove = async (object: S3Object): Promise<boolean> => {
    const { key, size } = object;
    if (skippedKeys.has(key) || !object.etag) return false;
    try {
      // Expire the references together before removing their object. A database failure leaves the
      // copy available. A failed S3 delete leaves an expired object for the next listing to retry.
      // Keep its last uploaded size, including zero, so catch-up can distinguish expiry from a first upload.
      const data = { offsiteKey: null, offsiteUploadedAt: null, offsiteSize: String(size), offsiteVersionId: null, offsiteEtag: null, offsiteModifiedAt: null };
      const intent = await prisma.$transaction(async tx => {
        const intentKey = intentKeyFor(target, key, null);
        const pending = await tx.offsiteBackupPendingDeletion.upsert({
          where: { intentKey },
          create: {
            destination: target, intentKey, objectKey: key,
            sizeBytes: BigInt(size), etag: object.etag, lastModified: new Date(object.lastModified),
          },
          update: {},
          select: { id: true, sizeBytes: true, etag: true, lastModified: true },
        });
        if (!sameObject(pending, object)) return null;
        for (const receipt of plainReceipts.get(key) ?? []) await expireReceipt(tx, receipt);
        await tx.vpsBackupRecord.updateMany({
          where: { offsiteKey: key, offsiteDestination: destination, offsiteUploadedAt: { lt: cutoff }, offsiteVersionId: null },
          data,
        });
        return pending;
      });
      return intent !== null && await finish(object, intent.id);
    } catch (err) {
      warn("offsite prune delete failed", key, err);
      return false;
    }
  };

  let newestRecovery: { key: string; at: number } | null = null;

  do {
    options?.signal?.throwIfAborted();
    const page = await client.listObjects(prefix, 1000, token);
    token = page.nextContinuationToken;
    for (const obj of page.objects ?? []) {
      options?.signal?.throwIfAborted();
      listed += 1;
      if (deleted >= maxDeletes) break;
      const lastModified = obj.lastModified ? new Date(obj.lastModified) : null;
      if (!lastModified || Number.isNaN(lastModified.getTime())) continue;
      try {
        assertDeletableObjectKey(obj.key);
        if (!obj.key.startsWith(prefix)) throw new Error("Object key outside the listed prefix");
      } catch (error) {
        warn("Skipping offsite object during retention", obj.key, error);
        continue;
      }
      const isRecovery = obj.key.startsWith(recoveryPrefix)
        && /^[^/\\]+_full_\d{8}_\d{6}-[a-f0-9]{64}\.tar\.gz$/.test(obj.key.slice(recoveryPrefix.length));
      const isProbe = /^_probe\/[a-f0-9]{16}\.probe$/.test(obj.key.slice(prefix.length));
      const receipt = managedKeys.get(obj.key);
      if (!isRecovery && !isProbe && !verifiedIntents.has(obj.key) && !receipt) continue;
      // Before the first deletion intent, compare against the upload, not the current listing alone.
      if (receipt && (!isUploadedObject(receipt, obj) || (receipt.size != null && receipt.size !== String(obj.size))
        || (receipt.etag && receipt.etag !== obj.etag))) continue;
      if (isRecovery && (!newestRecovery || lastModified.getTime() > newestRecovery.at)) {
        newestRecovery = { key: obj.key, at: lastModified.getTime() };
      }
      if (lastModified >= cutoff) continue;
      if (protectedObjects.unversioned.has(obj.key) || protectedObjects.versions.has(obj.key) || versionedKeys.has(obj.key)) continue;
      if (isRecovery) {
        recovery.push(obj); // decided below, once the newest bundle is known
        continue;
      }
      await remove(obj);
    }
    if (deleted >= maxDeletes) break;
  } while (token);

  for (const bundle of recovery) {
    if (deleted >= maxDeletes) break;
    if (bundle.key === newestRecovery?.key) continue;
    await remove(bundle);
  }

  logger.info("offsite prune finished", {
    listed,
    deleted, deletedVersions, hiddenCurrent,
    errors: errorCount,
    retentionDays,
    cutoff: cutoff.toISOString(),
  });

  return {
    enabled: true,
    listed,
    deleted, deletedVersions, hiddenCurrent,
    errorCount,
    errors,
    retentionDays,
    cutoffIso: cutoff.toISOString(),
  };
}

/** The newest uploaded offsite object per backup type, and per server and type for VPS backups. */
async function newestOffsiteObjects(destination: string, receipts: Receipt[], unbound: string[]) {
  const latest = new Map<string, Receipt>();
  for (const receipt of receipts) {
    const prior = latest.get(receipt.type);
    if (!prior || receipt.uploadedAt > prior.uploadedAt || receipt.uploadedAt === prior.uploadedAt && receipt.id > prior.id) latest.set(receipt.type, receipt);
  }
  const [vps, withoutDestination] = await Promise.all([
    prisma.vpsBackupRecord.findMany({
      where: { offsiteKey: { not: null }, offsiteDestination: destination },
      orderBy: [{ serverId: "asc" }, { backupType: "asc" }, { offsiteUploadedAt: "desc" }, { id: "desc" }],
      distinct: ["serverId", "backupType"],
      select: { offsiteKey: true, offsiteVersionId: true },
    }),
    // compat(remove by 2027-06-30): VPS copies uploaded before their destination was recorded (2026-11-20) name no
    // bucket, so their keys are protected on every destination until they are pruned or uploaded again.
    prisma.vpsBackupRecord.findMany({ where: { offsiteKey: { not: null }, offsiteDestination: null }, select: { offsiteKey: true } }),
  ]);
  const unversioned = new Set([...unbound, ...withoutDestination.flatMap(row => row.offsiteKey ? [row.offsiteKey] : [])]);
  const versions = new Map<string, Set<string>>();
  for (const { offsiteKey, offsiteVersionId } of [...vps, ...[...latest.values()].map((r) => ({ offsiteKey: r.key, offsiteVersionId: r.versionId }))]) {
    if (!offsiteKey) continue;
    if (!offsiteVersionId) { unversioned.add(offsiteKey); continue; }
    const kept = versions.get(offsiteKey) ?? new Set<string>();
    kept.add(offsiteVersionId);
    versions.set(offsiteKey, kept);
  }
  return { unversioned, versions };
}

