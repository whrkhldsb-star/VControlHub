import { describe, expect, it, vi } from "vitest";
import type { SessionPayload } from "@/lib/auth/session";
import { MIRROR_ROSTER_END, readMirrorRoster, SYNC_PREVIEW_PATHS, syncChangePlan } from "../mirror-directories";

const state = vi.hoisted(() => ({ job: null as Record<string, unknown> | null, commands: [] as string[] }));

// Execution-time authorisation has its own tests (execution-actor).
vi.mock("@/lib/auth/execution-actor", () => ({ executionRefusal: vi.fn(async () => null), loadExecutionActor: vi.fn() }));
vi.mock("@/lib/db", () => ({ prisma: {} }));
vi.mock("../service-crud", () => ({
  getSyncJobForExecution: vi.fn(async () => state.job),
  assertSyncEndpointsWithinReach: vi.fn(async () => undefined), assertDisjointSyncEndpoints: vi.fn(),
}));

/** One inventory as the roster command prints it: `type:device:inode:size:mtime:ctime path`, sorted, NUL-ended. */
function roster(entries: Array<[string, string, number, number]>) {
  const records = entries.map(([type, name, size, mtime]) => `${type}:64:${name.length}:${size}:${mtime}.25:${mtime}.5 ${name}`);
  return Buffer.from([...records.sort(), MIRROR_ROSTER_END, ""].join("\0"), "latin1").toString("base64");
}
const SOURCE = roster([["d", "photos", 0, 10], ["f", "photos/a.jpg", 1000, 100], ["f", "photos/b.jpg", 2000, 200], ["f", "same.txt", 5, 50], ["l", "latest", 0, 60]]);
const TARGET = roster([["d", "photos", 0, 10], ["f", "photos/b.jpg", 1999, 200], ["f", "same.txt", 5, 50], ["f", "old.log", 7, 70]]);

vi.mock("@/lib/ssh/client", () => ({
  buildSshParamsFromServer: vi.fn(async (server: { host: string }) => ({ host: server.host })),
  execRemoteCommand: vi.fn(async ({ host, command }: { host: string; command: string }) => {
    state.commands.push(command);
    const src = host === "source.invalid";
    const ok = (stdout: string) => ({ stdout, stderr: "", exitCode: 0 });
    if (command.startsWith("realpath")) return ok(src ? "/srv/photos\n" : "/backup/photos\n");
    if (command.includes("base64 -w")) return ok(src ? SOURCE : TARGET);
    if (command.includes("VCH_SYNC_DIRECTORY")) {
      return ok(`${src ? "VCH_SYNC_SOURCE=ready" : "VCH_SYNC_TARGET=nonempty"}\nVCH_SYNC_DIRECTORY\n${src ? "1" : "2"}0000000-0000-0000-0000-000000000000\n0:62 / /\n62:3\n62:2\n`);
    }
    return { stdout: "", stderr: `unexpected command: ${command.slice(0, 60)}`, exitCode: 99 };
  }),
}));

const { previewSyncRun } = await import("../runtime-preflight");
const actor: SessionPayload = { userId: "owner", roles: ["admin"], currentTeamId: null, username: "owner", mustChangePassword: false };
const updatedAt = new Date("2026-12-22T00:00:00Z");

function useJob(syncType: string, deleteOrphans: boolean) {
  state.commands = [];
  state.job = {
    id: "job-1", updatedAt, status: "IDLE", syncType, deleteOrphans, compress: false, teamId: null, createdBy: "owner",
    sourceServerId: "src", targetServerId: "dst", sourcePath: "/srv/photos", targetPath: "/backup/photos",
    sourceServer: { id: "src", name: "camera box", host: "source.invalid", port: 22, username: "fixture", sshKey: null, teamId: null },
    targetServer: { id: "dst", name: "backup box", host: "target.invalid", port: 22, username: "fixture", sshKey: null, teamId: null },
  };
}

describe("a sync can be previewed", () => {
  it("[P3-7] lists what a run would copy (new or changed files and links) and, when it deletes, what it would delete", () => {
    const plan = syncChangePlan(readMirrorRoster(SOURCE), readMirrorRoster(TARGET), true);
    expect(plan).toEqual({ copyCount: 3, bytes: 3000, copies: ["latest", "photos/a.jpg", "photos/b.jpg"], deleteCount: 1, deletions: ["old.log"] });
    // A job that never deletes leaves the extra file alone; a missing target receives everything.
    expect(syncChangePlan(readMirrorRoster(SOURCE), readMirrorRoster(TARGET), false)).toMatchObject({ deleteCount: 0, deletions: [] });
    expect(syncChangePlan(readMirrorRoster(SOURCE), undefined, false)).toMatchObject({ copyCount: 4, bytes: 3005 });
  });

  it("[P3-7] counts every change but lists the first hundred paths, by their UTF-8 names", () => {
    const many = roster(Array.from({ length: 150 }, (_, i) => ["f", Buffer.from(`照片-${String(i).padStart(3, "0")}.jpg`).toString("latin1"), 10, 1] as [string, string, number, number]));
    const plan = syncChangePlan(readMirrorRoster(many), undefined, false);
    expect(plan.copyCount).toBe(150);
    expect(plan.copies).toHaveLength(SYNC_PREVIEW_PATHS);
    expect(plan.copies[0]).toBe("照片-000.jpg");
  });

  it("[P3-7] previews a copy that never deletes with read-only commands only, at the directories the run would use", async () => {
    useJob("MIRROR", false);
    const preview = await previewSyncRun("job-1", actor, updatedAt, { preview: true });
    expect(preview).toMatchObject({ targetPath: "/backup/photos", changes: { copyCount: 3, bytes: 3000, deleteCount: 0 } });
    // Nothing is created, granted or transferred on either side.
    for (const command of state.commands) expect(command).not.toMatch(/mkdir|authorized_keys|rsync |tar -|rm -/);
  });

  it("[P3-7] previews a mirror's deletions with the same plan its confirmation uses", async () => {
    useJob("MIRROR", true);
    const preview = await previewSyncRun("job-1", actor, updatedAt, { preview: true });
    expect(preview).toMatchObject({ deletions: 1, changes: { deleteCount: 1, deletions: ["old.log"] } });
    expect(preview.revision).toBe((await previewSyncRun("job-1", actor, updatedAt)).revision);
  });

  it("[P3-7] says plainly that a two-way job cannot be previewed, and refuses a running one", async () => {
    useJob("BIDIRECTIONAL", false);
    await expect(previewSyncRun("job-1", actor, updatedAt, { preview: true })).rejects.toMatchObject({ status: 422 });
    useJob("MIRROR", false);
    state.job!.status = "RUNNING";
    await expect(previewSyncRun("job-1", actor, updatedAt, { preview: true })).rejects.toMatchObject({ status: 409 });
    expect(state.commands).toEqual([]);
  });
});
