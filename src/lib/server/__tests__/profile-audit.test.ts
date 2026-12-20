import { Prisma } from "@prisma/client";
import { describe, expect, it } from "vitest";
import { serverProfileChanges, windowsSftpChanges } from "../profile-audit";

type Snapshot = Parameters<typeof serverProfileChanges>[0];

const windows: Snapshot = {
  operatingSystem: "WINDOWS", name: "billing", host: "93.184.216.10", port: 3389, username: "Administrator",
  description: "old", tags: ["prod"], policyTags: [], enabled: true, connectionType: "PASSWORD", managementMode: "DIRECT",
  syncTargetAuth: "inherit", hostKeySha256: null, rdpDomain: null, rdpIgnoreCertificate: false, rdpCertificateSha256: null,
  costAutoSync: false, costMonthlyAmount: new Prisma.Decimal("12.5"), costCurrency: "CNY", costProvider: null,
  expiresAt: null, trafficQuotaBytes: null, trafficQuotaMode: "sum",
  password: "sealed-sftp", sshKeyId: null, rdpPassword: "sealed-rdp", agentTokenHash: null,
};

/** What the Windows writer sets on every save: each form field, written back whether it changed or not. */
const resubmitted = {
  name: "billing", host: "93.184.216.10", port: 3389, username: "Administrator", description: "old", tags: ["prod"],
  managementMode: "DIRECT", rdpDomain: null, rdpIgnoreCertificate: false, rdpCertificateSha256: null,
  costAutoSync: false, costMonthlyAmount: new Prisma.Decimal("12.50"), costCurrency: "CNY", costProvider: null,
};

const linux: Snapshot = {
  ...windows, operatingSystem: "LINUX", port: 22, username: "root", password: "sealed-ssh", rdpPassword: null,
  hostKeySha256: "SHA256:pinned",
};

describe("server profile changes", () => {
  it("[U5-10] records only the description when the form sends every field back with its password boxes blank", () => {
    expect(serverProfileChanges(windows, { ...resubmitted, description: "new" })).toEqual({
      description: { before: "old", after: "new" },
    });
  });

  it("[U5-10] names a replaced credential without its value and leaves an unchanged one out", () => {
    const changes = serverProfileChanges(windows, { ...resubmitted, rdpPassword: "sealed-rdp-2" });
    expect(changes).toEqual({ rdpPassword: { credential: "replaced" } });
    expect(JSON.stringify(changes)).not.toContain("sealed");
    // A Windows server keeps its SFTP password where a Linux server keeps its SSH password.
    expect(serverProfileChanges(windows, { password: "sealed-sftp-2" })).toEqual({ windowsSftpPassword: { credential: "replaced" } });
  });

  it("tells a cleared password and a new key reference apart when a login switches to a key", () => {
    expect(serverProfileChanges(linux, { connectionType: "SSH_KEY", sshKeyId: "key_1", password: null })).toEqual({
      password: { credential: "cleared" },
      sshKey: { credential: "replaced" },
      connectionType: { before: "PASSWORD", after: "SSH_KEY" },
    });
    expect(serverProfileChanges({ ...linux, sshKeyId: "key_1" }, { sshKeyId: "key_1", password: null, hostKeySha256: "SHA256:pinned" }))
      .toEqual({ password: { credential: "cleared" } });
  });

  it("records the Agent credential a management mode change revokes", () => {
    expect(serverProfileChanges({ ...linux, managementMode: "AGENT", agentTokenHash: "hash" }, { managementMode: "DIRECT", agentTokenHash: null }))
      .toEqual({ agentToken: { credential: "cleared" }, managementMode: { before: "AGENT", after: "DIRECT" } });
    expect(serverProfileChanges(linux, { agentTokenHash: null })).toEqual({});
  });

  it("reads billing in the units of the edit form", () => {
    const changes = serverProfileChanges(windows, {
      expiresAt: new Date("2026-11-09T15:59:59.000Z"), trafficQuotaBytes: BigInt(1610612736), trafficQuotaMode: "out",
      costMonthlyAmount: new Prisma.Decimal("13"),
    });
    expect(changes).toEqual({
      expiresOn: { before: null, after: "2026-11-09" },
      trafficQuotaGb: { before: null, after: 1.5 },
      trafficQuotaMode: { before: "sum", after: "out" },
      costMonthlyAmount: { before: "12.50", after: "13.00" },
    });
    expect(serverProfileChanges({ ...windows, trafficQuotaBytes: BigInt(1610612736) }, { trafficQuotaBytes: null }))
      .toEqual({ trafficQuotaGb: { before: 1.5, after: null } });
  });

  it("treats an emptied text as empty and compares lists by their items", () => {
    expect(serverProfileChanges({ ...windows, description: null }, { description: "", tags: ["prod"] })).toEqual({});
    expect(serverProfileChanges(windows, { description: null, tags: ["prod", "billing"] })).toEqual({
      description: { before: "old", after: null },
      tags: { before: ["prod"], after: ["prod", "billing"] },
    });
  });

  it("adds the storage settings the writer passes, only where they differ", () => {
    expect(serverProfileChanges(linux, {}, [["storagePath", "/root/drive", "/data/drive"]]))
      .toEqual({ storagePath: { before: "/root/drive", after: "/data/drive" } });
    const drive = { port: 22, username: "files", basePath: "/C:/files" };
    expect(serverProfileChanges(windows, {}, windowsSftpChanges(drive, drive))).toEqual({});
    expect(serverProfileChanges(windows, {}, windowsSftpChanges(null, drive))).toEqual({
      windowsSftpEnabled: { before: false, after: true },
      windowsSftpPort: { before: null, after: 22 },
      windowsSftpUsername: { before: null, after: "files" },
      windowsSftpPath: { before: null, after: "/C:/files" },
    });
    expect(windowsSftpChanges(drive, null)).toEqual([]);
  });
});
