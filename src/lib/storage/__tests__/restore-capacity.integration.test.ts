// @vitest-environment node
import { randomUUID } from "node:crypto";
import { mkdtemp, mkdir, writeFile, rm } from "node:fs/promises";
import { join } from "node:path";
import { tmpdir } from "node:os";
import { afterAll, afterEach, beforeAll, beforeEach, describe, expect, it, vi } from "vitest";
import type { SessionPayload } from "@/lib/auth/session";
vi.hoisted(() => { vi.stubEnv("DB_POOL_SIZE", "2"); });
afterAll(() => vi.unstubAllEnvs());
const state=vi.hoisted(()=>({session:null as SessionPayload|null}));
vi.mock("@/lib/auth/authorization",async(importOriginal)=>({...await importOriginal<typeof import("@/lib/auth/authorization")>(),requirePermission:async()=>state.session!}));
vi.mock("@/lib/i18n/server-locale",()=>({serverT:async()=>((key:string)=>key),withServerActionLocale:async<T,>(action:()=>Promise<T>)=>action()}));
import { prisma } from "@/lib/db";
import { assertStorageAccess, releaseStorageQuotaGuard, getStorageAccessUsage } from "../access-control";
import { localRootIdentity, localPathVersion } from "../local-identity";
import { restoreRecycledEntry } from "@/lib/files/recycle-operations";
import { assertDisposableTestDatabase } from "@/test/assert-test-db";
describe.skipIf(process.env.RUN_DATABASE_INTEGRATION_TESTS !== "1")("restore capacity", () => {
  const id=`audit-r2-quota-${randomUUID()}`;
  let dir:string;
  const actor=(u:string):SessionPayload=>({userId:u,username:u,roles:[],permissions:["storage:read","storage:write","storage:delete"],currentTeamId:id,mustChangePassword:false});
  beforeAll(async()=>{
    assertDisposableTestDatabase();
    await prisma.team.create({data:{id,name:id,slug:id}});
    await prisma.user.createMany({data:[id,`${id}-peer`].map(id=>({id,username:id,passwordHash:"not-a-login"}))});
    state.session=actor(id);
  });
  beforeEach(async () => {
    dir = await mkdtemp(join(tmpdir(), "vch-audit-r2-quota-"));
    await prisma.storageNode.create({ data: { id, name: id, teamId: id, driver: "LOCAL", basePath: dir } });
  });
  afterEach(async () => {
    await rm(dir, { recursive: true, force: true });
    await prisma.storageNode.deleteMany({ where: { id } });
  });

  async function seedFile({ isDeleted = true, ...limits }: { quotaBytes: number; maxFileBytes?: number; isDeleted?: boolean }) {
    const name = isDeleted ? "deleted.txt" : "existing.txt";
    await writeFile(join(dir, name), "x".repeat(80));
    await prisma.userStorageAccess.create({
      data: { userId: id, storageNodeId: id, pathPrefix: "", canRead: true, canWrite: true, canDelete: true, ...limits },
    });
    return prisma.fileEntry.create({
      data: {
        storageNodeId: id, name, relativePath: name, entryType: "FILE", size: BigInt(80), isDeleted,
        deletedAgentRoot: isDeleted ? await localRootIdentity(dir) : null,
        storageVersion: await localPathVersion(dir, name),
      },
    });
  }

  it("recycle restore refuses bytes above current quota and file-size cap",async()=>{
    const entry = await seedFile({ quotaBytes: 5, maxFileBytes: 5 });
    const admission=await assertStorageAccess({session:actor(id),storageNodeId:id,relativePath:"deleted.txt",operation:"write",writeBytes:80});
    expect(admission.allowed).toBe(false);await releaseStorageQuotaGuard(admission);
    const form={fileEntryId:entry.id,deletedAt:entry.updatedAt.toISOString()};
    await expect(restoreRecycledEntry(state.session!,form,(k)=>k)).rejects.toMatchObject({status:422});
    expect((await prisma.fileEntry.findUniqueOrThrow({where:{id:entry.id}})).isDeleted).toBe(true);
    expect(await getStorageAccessUsage({storageNodeId:id,pathPrefix:""})).toBe(BigInt(80));
  });
  it("applies quota alone and admits a restore once capacity is sufficient",async()=>{
    const entry = await seedFile({ quotaBytes: 5 });
    const form={fileEntryId:entry.id,deletedAt:entry.updatedAt.toISOString()};
    await expect(restoreRecycledEntry(state.session!,form,(k)=>k)).rejects.toMatchObject({status:422});
    await prisma.userStorageAccess.updateMany({where:{userId:id},data:{quotaBytes:BigInt(100)}});
    expect(await restoreRecycledEntry(state.session!,form,(k)=>k)).toHaveProperty("success");
    expect(await getStorageAccessUsage({storageNodeId:id,pathPrefix:""})).toBe(BigInt(80));
  });
  it("checks a deleted directory batch as a whole before reviving any child",async()=>{
    await seedFile({ quotaBytes: 100, isDeleted: false });
    await mkdir(join(dir,"folder"));
    await writeFile(join(dir,"folder","a.txt"),"x".repeat(15));
    await writeFile(join(dir,"folder","b.txt"),"x".repeat(15));
    const root=await prisma.fileEntry.create({data:{storageNodeId:id,name:"folder",relativePath:"folder",entryType:"DIRECTORY",isDeleted:true,deleteBatchId:"folder-batch",deletedAgentRoot:await localRootIdentity(dir),storageVersion:await localPathVersion(dir,"folder")}});
    await prisma.fileEntry.createMany({data:await Promise.all(["a.txt","b.txt"].map(async name=>({storageNodeId:id,name,relativePath:`folder/${name}`,entryType:"FILE" as const,size:BigInt(15),isDeleted:true,deleteBatchId:"folder-batch",deletedAgentRoot:await localRootIdentity(dir),storageVersion:await localPathVersion(dir,"folder/"+name)})))});
    const form={fileEntryId:root.id,deleteBatchId:"folder-batch"};
    await expect(restoreRecycledEntry(state.session!,form,(k)=>k)).rejects.toMatchObject({status:422});
    expect(await prisma.fileEntry.count({where:{storageNodeId:id,deleteBatchId:"folder-batch",isDeleted:true}})).toBe(3);
    await prisma.userStorageAccess.updateMany({where:{userId:id},data:{quotaBytes:BigInt(120)}});
    const innerGrant=await prisma.userStorageAccess.create({data:{userId:id,storageNodeId:id,pathPrefix:"folder/a.txt",canWrite:true,canDelete:true,quotaBytes:BigInt(14)}});
    await expect(restoreRecycledEntry(state.session!,form,(k)=>k)).rejects.toMatchObject({status:422});
    await prisma.userStorageAccess.delete({where:{id:innerGrant.id}});
    const stale={fileEntryId:root.id,deleteBatchId:"previous-batch"};
    await expect(restoreRecycledEntry(state.session!,stale,(k)=>k)).rejects.toMatchObject({status:404});
    expect(await prisma.fileEntry.count({where:{storageNodeId:id,deleteBatchId:"folder-batch",isDeleted:true}})).toBe(3);
    expect(await restoreRecycledEntry(state.session!,form,(k)=>k)).toHaveProperty("success");
    expect(await prisma.fileEntry.count({where:{storageNodeId:id,isDeleted:false}})).toBe(4);
    expect(await getStorageAccessUsage({storageNodeId:id,pathPrefix:""})).toBe(BigInt(110));
  });
});
