import type { Prisma } from "@prisma/client";
import { isRecord } from "@/lib/type-guards";

type Db = Prisma.TransactionClient;

/** The installers that stage a pending Agent control credential. */
export const INSTALL_SLOT_KINDS = ["linux", "unified", "windows"] as const;
export type InstallSlotKind = (typeof INSTALL_SLOT_KINDS)[number];

export type InstallSlot = {
  kind: InstallSlotKind;
  /** HMAC binding the candidate's token hash to the server's owner, endpoint and current identity. */
  proof: string;
  expiresAt: Date;
  /** The exact staged row, so a consume never deletes a slot staged after it was read. */
  ref: { id: string; updatedAt: Date } | { legacyKey: string; value: string };
};

// compat(remove by 2027-03-31): hub processes from before the typed table staged the slot in a settings row,
// and one can still be running while a release that migrated rolls out.
const legacyKey = (serverId: string) => "agent.install." + serverId;

function parseLegacySlot(value: string): Omit<InstallSlot, "ref"> | null {
  const [timestamp, proof, tag] = value.split(".");
  const expires = Number(timestamp);
  if (!Number.isSafeInteger(expires) || !/^[a-f0-9]{64}$/.test(proof ?? "")) return null;
  return { kind: tag === "unified" ? "unified" : "linux", proof: proof!, expiresAt: new Date(expires) };
}

/** Stages the host's pending credential. A new candidate supersedes every older one, of any installer. */
export async function stageInstallSlot(db: Db, serverId: string, kind: InstallSlotKind, proof: string, expiresAt: Date) {
  await db.agentInstallSlot.deleteMany({ where: { serverId, purpose: { in: INSTALL_SLOT_KINDS.filter(other => other !== kind) } } });
  await db.setting.deleteMany({ where: { key: legacyKey(serverId) } });
  return db.agentInstallSlot.upsert({
    where: { serverId_purpose: { serverId, purpose: kind } },
    create: { serverId, purpose: kind, payload: { proof }, expiresAt },
    update: { payload: { proof }, expiresAt },
    select: { id: true, updatedAt: true },
  });
}

/** The staged slot, expired or not. Read after locking the server row so a concurrent stage is visible. */
export async function findInstallSlot(db: Db, serverId: string): Promise<InstallSlot | null> {
  const row = await db.agentInstallSlot.findFirst({
    where: { serverId, purpose: { in: [...INSTALL_SLOT_KINDS] } },
    orderBy: { updatedAt: "desc" },
    select: { id: true, purpose: true, payload: true, expiresAt: true, updatedAt: true },
  });
  if (row) {
    const proof = isRecord(row.payload) ? row.payload.proof : undefined;
    const kind = INSTALL_SLOT_KINDS.find(candidate => candidate === row.purpose);
    if (!kind || typeof proof !== "string" || !/^[a-f0-9]{64}$/.test(proof)) return null;
    return { kind, proof, expiresAt: row.expiresAt, ref: { id: row.id, updatedAt: row.updatedAt } };
  }
  const legacy = await db.setting.findUnique({ where: { key: legacyKey(serverId) }, select: { key: true, value: true } });
  const parsed = legacy && parseLegacySlot(legacy.value);
  return parsed ? { ...parsed, ref: { legacyKey: legacy.key, value: legacy.value } } : null;
}

/** Whether a candidate is staged: the current Agent then finishes its work but takes no new claims. */
export async function hasLiveInstallSlot(db: Db, serverId: string, now = Date.now()) {
  const slot = await findInstallSlot(db, serverId);
  return Boolean(slot && slot.expiresAt.getTime() > now);
}

/** Single use: true only for the caller whose delete removed exactly the slot it verified. */
export async function consumeInstallSlot(db: Db, serverId: string, slot: InstallSlot) {
  const { ref } = slot;
  const consumed = "id" in ref
    ? await db.agentInstallSlot.deleteMany({ where: { id: ref.id, serverId, updatedAt: ref.updatedAt } })
    : await db.setting.deleteMany({ where: { key: ref.legacyKey, value: ref.value } });
  if (consumed.count && "id" in ref) await db.setting.deleteMany({ where: { key: legacyKey(serverId) } });
  return consumed.count > 0;
}

/** An installer that gave up removes the slot it staged, never a newer one. */
export function withdrawInstallSlot(db: Db, staged: { id: string; updatedAt: Date }) {
  return db.agentInstallSlot.deleteMany({ where: { id: staged.id, updatedAt: staged.updatedAt } });
}

/** Transfer, mode changes and deletion discard every pending candidate of the host. */
export async function discardInstallSlots(db: Db, serverId: string) {
  await db.agentInstallSlot.deleteMany({ where: { serverId, purpose: { in: [...INSTALL_SLOT_KINDS] } } });
  await db.setting.deleteMany({ where: { key: legacyKey(serverId) } });
}
