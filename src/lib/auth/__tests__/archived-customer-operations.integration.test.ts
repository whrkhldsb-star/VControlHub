// @vitest-environment node
import { randomUUID } from "node:crypto";
import { mkdtemp, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { expect, it, onTestFinished } from "vitest";
import { prisma } from "@/lib/db";
import { assertDisposableTestDatabase } from "@/test/assert-test-db";
import type { SessionPayload } from "../session";

type Scenario = {
  table: string;
  prepare(id: string, session: SessionPayload): Promise<{
    read(visible: boolean): Promise<void>;
    write(): Promise<unknown>;
  }>;
};

async function createNode(id: string) {
  const basePath = await mkdtemp(join(tmpdir(), "customer-files-"));
  onTestFinished(() => rm(basePath, { recursive: true, force: true }));
  return prisma.storageNode.create({ data: { id, name: id, teamId: id, driver: "LOCAL", basePath } });
}

const cases: Scenario[] = [
  {
    table: "command requests",
    async prepare(id, session) {
      const { listCommandRequestPage, getCommandRequestForViewer, reviewCommandRequest, cancelCommandRequest } =
        await import("@/lib/command/service-requests");
      const { dashboardCommands } = await import("@/lib/dashboard/attention-queries");
      const initial = (await listCommandRequestPage(session)).pendingCount;
      await prisma.commandRequest.create({ data: {
        id, teamId: id, requesterId: session.userId, title: id, command: "uptime", initiatedByType: "USER", origin: "USER_UI",
      } });
      const decision = { commandRequestId: id, approverId: session.userId, approved: false };
      return {
        async read(visible) {
          const page = await listCommandRequestPage(session, undefined, 10, { filter: "waiting_on_me" });
          expect(page.pendingCount).toBe(initial + Number(visible));
          expect((await dashboardCommands(session)).pendingApprovals).toBe(page.pendingCount);
          expect(page.requests.some(row => row.id === id)).toBe(visible);
          expect((await getCommandRequestForViewer(session, id))?.id).toBe(visible ? id : undefined);
          if (!visible) {
            await expect(reviewCommandRequest({ ...decision, approved: true }, session)).rejects.toMatchObject({ status: 404 });
            await expect(cancelCommandRequest({ commandRequestId: id, actorId: session.userId, session })).rejects.toMatchObject({ status: 404 });
          }
        },
        write: () => reviewCommandRequest(decision, session),
      };
    },
  },
  {
    table: "storage nodes",
    async prepare(id, session) {
      const { getStorageOverview } = await import("@/lib/storage/service-overview");
      const { deleteStorageNode, listStorageNodes, updateStorageNode } = await import("@/lib/storage/service-nodes");
      const { getStorageFileNode } = await import("@/lib/storage/file-content");
      const { createStorageFolder } = await import("@/lib/files/create-folder");
      const { uploadStorageFile } = await import("@/lib/storage/single-upload");
      const { initMediaUploadSession } = await import("@/lib/storage/upload-session");
      const initial = (await getStorageOverview(session)).stats.totalNodes;
      await createNode(id);
      await updateStorageNode({ storageNodeId: id, name: "Drive" }, session);
      return {
        async read(visible) {
          const overview = await getStorageOverview(session);
          expect(overview.stats.totalNodes).toBe(initial + Number(visible));
          expect(overview.nodes.find(row => row.id === id)?.name).toBe(visible ? "Drive" : undefined);
          const picker = await listStorageNodes(session, "read", { compact: true, id, picker: true });
          expect(picker.map(row => row.id)).toEqual(visible ? [id] : []);
          expect((await getStorageFileNode(id, session))?.id).toBe(visible ? id : undefined);
          if (!visible) {
            await expect(deleteStorageNode(id, session)).rejects.toMatchObject({ status: 404 });
            await expect(createStorageFolder(session, { storageNodeId: id, folderName: "new" }, key => key)).rejects.toMatchObject({ status: 404 });
            const form = new FormData();
            form.set("storageNodeId", id);
            form.set("relativePath", "new.txt");
            form.set("file", new Blob(["file"]));
            await expect(uploadStorageFile(form, session, "en", 1024)).rejects.toMatchObject({ status: 404 });
            await expect(initMediaUploadSession({
              userId: session.userId, session, filename: "new.txt", storageNodeId: id, mimeType: "text/plain", totalSize: 4,
            })).rejects.toMatchObject({ status: 404 });
          }
        },
        write: () => updateStorageNode({ storageNodeId: id, name: "Renamed" }, session),
      };
    },
  },
  {
    table: "file entries",
    async prepare(id, session) {
      const { listFileEntries, listDeletedFileEntries, restoreFileEntry } = await import("@/lib/storage/service-entries");
      const { localPathVersion, localRootIdentity } = await import("@/lib/storage/local-identity");
      const { getRecycleBinPage } = await import("@/lib/files/recycle-bin");
      const { updateFilePreference } = await import("@/lib/files/preferences");
      const { executeDeleteFile } = await import("@/lib/files/delete-operation");
      const { executeMoveFile } = await import("@/lib/files/move-operation");
      const { renameFileEntry } = await import("@/lib/files/rename-operation");
      const { restoreRecycledEntry, permanentlyDeleteEntry } = await import("@/lib/files/recycle-operations");
      const { basePath } = await createNode(id);
      await writeFile(join(basePath, "deleted.txt"), "still here");
      const entry = { storageNodeId: id, entryType: "FILE" as const };
      await prisma.fileEntry.createMany({ data: [
        { ...entry, id, name: "live.txt", relativePath: "live.txt" },
        { ...entry, id: id + "-deleted", name: "deleted.txt", relativePath: "deleted.txt", isDeleted: true, deleteBatchId: id,
          deletedAgentRoot: await localRootIdentity(basePath), storageVersion: await localPathVersion(basePath, "deleted.txt") },
      ] });
      return {
        async read(visible) {
          const bin = await getRecycleBinPage(session, { nodeId: id, page: 1, pageSize: 10 });
          expect(bin.pagination.totalItems).toBe(Number(visible));
          expect(bin.nodes.some(row => row.id === id)).toBe(visible);
          expect(bin.entries.map(row => row.id)).toEqual(visible ? [id + "-deleted"] : []);
          expect((await listDeletedFileEntries(id, {}, session)).length).toBe(Number(visible));
          expect((await listFileEntries(id, {}, session)).map(row => row.id)).toEqual(visible ? [id] : []);
          if (!visible) {
            const recycled = { fileEntryId: id + "-deleted", deleteBatchId: id };
            const missing = { status: 404 };
            await expect(updateFilePreference(session, { fileEntryId: id, favorite: true })).rejects.toMatchObject(missing);
            await expect(executeDeleteFile(session, { fileEntryId: id }, "en")).rejects.toMatchObject(missing);
            await expect(executeMoveFile(session, { fileEntryId: id, targetDir: "new" }, "en")).rejects.toMatchObject(missing);
            await expect(renameFileEntry(session, { fileEntryId: id, newName: "new" }, key => key)).rejects.toMatchObject(missing);
            await expect(restoreRecycledEntry(session, recycled, key => key)).rejects.toMatchObject(missing);
            await expect(permanentlyDeleteEntry(session, recycled, key => key)).rejects.toMatchObject(missing);
          }
        },
        write: () => restoreFileEntry({ fileEntryId: id + "-deleted" }, session),
      };
    },
  },
  {
    table: "alert rules",
    async prepare(id, session) {
      const { deleteAlertRule, listAlertRules, toggleAlertRule, updateAlertRule } = await import("@/lib/alert/service");
      const { acknowledgeAlertIncident, listAlertIncidents, resolveAlertIncidentManually } = await import("@/lib/alert/incident-access");
      const { dashboardStats } = await import("@/lib/monitoring/dashboard");
      const { openIncidentSummary } = await import("@/lib/dashboard/attention-queries");
      const rules = (await dashboardStats(session)).enabledAlertRuleCount;
      const incidents = (await openIncidentSummary(session)).count;
      const condition = { metric: "cpu_usage", operator: "gt", threshold: 80 };
      await prisma.alertRule.create({ data: { id, teamId: id, name: id, ...condition } });
      await prisma.alertIncident.create({ data: {
        id, ruleId: id, fingerprint: id, serverName: id, title: id, message: id, value: 99, ...condition,
      } });
      const action = { incidentId: id, userId: session.userId, session };
      return {
        async read(visible) {
          expect((await listAlertRules(session)).some(rule => rule.id === id)).toBe(visible);
          expect((await dashboardStats(session)).enabledAlertRuleCount).toBe(Number(rules) + Number(visible));
          expect((await openIncidentSummary(session)).count).toBe(incidents + Number(visible));
          expect((await listAlertIncidents({ session, incidentId: id })).map(row => row.id)).toEqual(visible ? [id] : []);
          if (!visible) {
            await expect(deleteAlertRule(id, session)).rejects.toMatchObject({ status: 404 });
            await expect(updateAlertRule(id, { threshold: 90 }, session)).rejects.toMatchObject({ status: 404 });
            await expect(acknowledgeAlertIncident(action)).rejects.toMatchObject({ status: 404 });
            await expect(resolveAlertIncidentManually(action)).rejects.toMatchObject({ status: 404 });
          }
        },
        write: () => toggleAlertRule(id, session),
      };
    },
  },
  {
    table: "jobs",
    async prepare(id, session) {
      const { cancelJob } = await import("@/lib/job/service-lifecycle");
      const { getJobBacklogMetrics } = await import("@/lib/job/metrics");
      const { requireJobForEvents } = await import("@/lib/job/event-access");
      const { cancelFileOperation, listFileOperations } = await import("@/lib/files/operation-requests");
      const { FILE_OPERATION_JOB_TYPE } = await import("@/lib/files/operation-schema");
      const initial = (await getJobBacklogMetrics(session)).pending;
      await prisma.job.create({ data: {
        id, teamId: id, createdBy: session.userId, type: FILE_OPERATION_JOB_TYPE, title: id,
        payload: { action: "delete", fileEntryIds: [id] },
      } });
      return {
        async read(visible) {
          expect((await getJobBacklogMetrics(session)).pending).toBe(initial + Number(visible));
          expect((await listFileOperations(session)).jobs.map(row => row.id)).toEqual(visible ? [id] : []);
          if (visible) {
            expect((await requireJobForEvents(id, session)).id).toBe(id);
          } else {
            await expect(requireJobForEvents(id, session)).rejects.toMatchObject({ status: 404 });
            expect(await cancelJob(id, session)).toEqual({ count: 0 });
          }
        },
        write: () => cancelFileOperation(session, id),
      };
    },
  },
  {
    table: "media items",
    async prepare(id, session) {
      const { getMediaItem, updateMediaTags } = await import("@/lib/media/service");
      const { listMediaPage, listMediaTypeCounts } = await import("@/lib/media/library-query");
      await createNode(id);
      const file = { id, storageNodeId: id, name: id + ".png", relativePath: id + ".png", mimeType: "image/png" };
      await prisma.fileEntry.create({ data: { ...file, entryType: "FILE" } });
      await prisma.mediaItem.create({ data: { ...file, fileEntryId: id, mediaType: "image", tags: [] } });
      return {
        async read(visible) {
          const filters = { q: id, session };
          const page = await listMediaPage(filters);
          expect(page.media.map(row => row.id)).toEqual(visible ? [id] : []);
          expect(page.total).toBe(Number(visible));
          expect((await listMediaTypeCounts(filters)).image).toBe(Number(visible));
          expect((await getMediaItem(id, session))?.favorite).toBe(visible ? false : undefined);
        },
        write: () => updateMediaTags({ id, session, favorite: true }),
      };
    },
  },
  {
    table: "backup records",
    async prepare(id, session) {
      const { getBackupRecord, listBackupRecords, prepareBackupRecordRetry, voidBackupRecord } = await import("@/lib/backup/service-crud");
      const { exportMigrationPackage } = await import("@/lib/backup/migration-package");
      const { latestScheduledBackups, listBackupSchedules } = await import("@/lib/backup/schedule-service");
      const platform = id + "-platform";
      const record = { type: "DATABASE", status: "FAILED", filePath: "backups/" + id + ".sql.gz" };
      await prisma.backupRecord.create({ data: { ...record, id: platform } });
      const initial = (await listBackupRecords(session)).policySummary.totalRecords;
      await prisma.backupSchedule.create({ data: { id, teamId: id, name: id, cronExpression: "0 3 * * *", backupType: "DATABASE" } });
      await prisma.backupRecord.create({ data: { ...record, id, scheduleId: id, teamId: id } });
      return {
        async read(visible) {
          const page = await listBackupRecords(session);
          expect(page.policySummary.totalRecords).toBe(initial + Number(visible));
          expect(page.some(row => row.id === id)).toBe(visible);
          expect(page.some(row => row.id === platform)).toBe(true);
          expect((await getBackupRecord(id, session))?.status).toBe(visible ? "FAILED" : undefined);
          expect((await listBackupSchedules("all", session)).some(row => row.id === id)).toBe(visible);
          expect((await latestScheduledBackups([id], session)).has(id)).toBe(visible);
          if (!visible) {
            await expect(prepareBackupRecordRetry({ id, session })).rejects.toMatchObject({ status: 404 });
            await expect(exportMigrationPackage({ backupId: id, session })).rejects.toMatchObject({ status: 404 });
          }
        },
        write: () => voidBackupRecord({ id, reason: "Discard failed attempt", session }),
      };
    },
  },
];

async function customer(prepare: Scenario["prepare"]) {
  const id = randomUUID();
  const session: SessionPayload = { userId: id, username: id, roles: ["admin"], currentTeamId: null, mustChangePassword: false };
  await prisma.team.create({ data: { id, name: id, slug: id } });
  await prisma.user.create({ data: { id, username: id, passwordHash: "fixture" } });
  return { id, session, probe: await prepare(id, session) };
}

it.skipIf(process.env.RUN_DATABASE_INTEGRATION_TESTS !== "1").each(cases)(
  "all customers hides $table and refuses writes until the customer is restored",
  async ({ prepare }) => {
    assertDisposableTestDatabase();
    const { deleteTeam, restoreTeam } = await import("@/lib/team/service");
    // Approvals and voids are final. Exercise the write on a live control before archiving its twin.
    const control = await customer(prepare);
    await control.probe.read(true);
    await control.probe.write();
    const { id, session, probe } = await customer(prepare);
    await probe.read(true);
    await deleteTeam(id, session);
    await probe.read(false);
    await expect(probe.write()).rejects.toMatchObject({ status: 404 });
    await restoreTeam(id, session);
    await probe.read(true);
    await probe.write();
  },
);
