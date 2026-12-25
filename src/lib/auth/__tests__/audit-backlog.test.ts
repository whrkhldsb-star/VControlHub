import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";

const { db, log } = vi.hoisted(() => ({ db: { create: vi.fn() }, log: { error: vi.fn() } }));
vi.mock("@/lib/db", () => ({ prisma: { auditLog: { create: db.create } } }));
vi.mock("@/lib/logging", () => ({ createLogger: () => log }));

type Row = { action: string; createdAt?: Date; actorId?: string; teamId?: string | null; severity: string; detail: Record<string, unknown> };
const NOON = new Date("2026-12-25T12:00:00Z");
const refusal = (code: string) => Object.assign(new Error(code), { code });

describe("an audit record the database does not take", () => {
  let audit: typeof import("../audit-log");
  let written: Row[];
  let available: (row: Row) => Error | null;
  beforeEach(async () => {
    vi.useFakeTimers({ now: NOON });
    vi.resetModules();
    Reflect.deleteProperty(globalThis, "__vcontrolhubAuditBacklog");
    log.error.mockClear();
    audit = await import("../audit-log");
    written = [];
    available = () => null;
    db.create.mockImplementation(async ({ data }: { data: Row }) => {
      const problem = available(data);
      if (problem) throw problem;
      written.push(data);
    });
  });
  afterEach(() => { vi.useRealTimers(); });
  const seconds = (count: number) => vi.advanceTimersByTimeAsync(count * 1_000);

  it("is written once the database answers again, in order and with the time it is about", async () => {
    available = () => new Error("Can't reach database server");
    await audit.auditUserAction("user", "server.delete", { name: "web" }, "WARNING", "team");
    await seconds(2);
    await audit.auditSystemAction("job.sweep", {});
    expect(written).toEqual([]);
    available = () => null;
    await seconds(4);
    expect(written.map(({ action, createdAt }) => [action, createdAt?.toISOString()])).toEqual([
      ["server.delete", "2026-12-25T12:00:00.000Z"], ["job.sweep", "2026-12-25T12:00:02.000Z"],
    ]);
    expect(written[0]).toMatchObject({ actorId: "user", teamId: "team", severity: "WARNING", detail: { name: "web" } });
  });

  it("waits longer between tries while the database stays away, a minute at most", async () => {
    available = () => refusal("P2024");
    await audit.auditSystemAction("job.sweep", {});
    db.create.mockClear();
    await seconds(5 + 10 + 20 + 40);
    expect(db.create).toHaveBeenCalledTimes(4);
    await seconds(120);
    expect(db.create).toHaveBeenCalledTimes(6);
    available = () => null;
    await seconds(60);
    expect(written.map(({ action }) => action)).toEqual(["job.sweep"]);
  });

  it("stays, with the ids in its text, when the account or the customer has been deleted since", async () => {
    available = (row) => row.actorId || row.teamId ? refusal("P2003") : null;
    await audit.auditUserAction("gone", "server.update", { serverId: "srv" }, undefined, "closed");
    await seconds(5);
    expect(written).toHaveLength(1);
    expect(written[0]).toMatchObject({ action: "server.update", createdAt: NOON, detail: { serverId: "srv", actorId: "gone", teamId: "closed" } });
    expect(written[0]!.actorId).toBeUndefined();
  });

  it("keeps its account and its customer through a deadlock", async () => {
    available = () => new Error("Can't reach database server");
    await audit.auditUserAction("user", "server.update", { serverId: "srv" }, undefined, "team");
    let deadlocks = 1;
    available = () => deadlocks-- > 0 ? refusal("P2034") : null;
    await seconds(5 + 10);
    expect(written).toHaveLength(1);
    expect(written[0]).toMatchObject({ actorId: "user", teamId: "team", createdAt: NOON, detail: { serverId: "srv" } });
  });

  it("is missed in the audit log itself when it can never be written, and does not hold up the ones behind it", async () => {
    available = (row) => row.action === "file.upload" ? refusal("P2023") : new Error("Can't reach database server");
    await audit.auditUserAction("user", "file.upload", {});
    await audit.auditUserAction("user", "file.delete", {});
    available = (row) => row.action === "file.upload" ? refusal("P2023") : null;
    await seconds(5);
    expect(written.map(({ action }) => action)).toEqual(["file.delete", "audit.records_lost"]);
    expect(written[1]).toMatchObject({ actorType: "SYSTEM", severity: "CRITICAL", detail: { count: 1, from: NOON.toISOString(), to: NOON.toISOString() } });
    await seconds(120);
    expect(written).toHaveLength(2);
  });

  it("does not fill the memory: beyond a thousand the rest is counted", async () => {
    available = () => new Error("Can't reach database server");
    for (let index = 0; index < 1_003; index += 1) await audit.auditSystemAction("job.sweep", { index });
    available = () => null;
    await seconds(5);
    expect(written).toHaveLength(1_001);
    expect(written.at(-1)).toMatchObject({ action: "audit.records_lost", detail: { count: 3 } });
  });

  it("is written before the process ends, also by the bundle that hears of the end", async () => {
    available = () => new Error("Can't reach database server");
    await audit.auditSystemAction("job.sweep", {});
    available = () => null;
    vi.resetModules();
    const { settleAuditRecords } = await import("../audit-backlog");
    const stillOnItsWay = audit.auditUserAction("user", "server.rdp.closed", {});
    await settleAuditRecords();
    expect(written.map(({ action }) => action)).toEqual(["server.rdp.closed", "job.sweep"]);
    expect(log.error).toHaveBeenCalledTimes(1);
    await stillOnItsWay;
    // The try that was due would write nothing twice.
    await seconds(60);
    expect(written).toHaveLength(2);
  });

  it("holds up the end of the process for seconds only, which says how many go with it", async () => {
    available = () => new Error("Can't reach database server");
    await audit.auditSystemAction("job.sweep", {});
    db.create.mockImplementation(() => new Promise(() => undefined));
    void audit.auditSystemAction("job.sweep", {});
    log.error.mockClear();
    const { settleAuditRecords } = await import("../audit-backlog");
    const ended = vi.fn();
    void settleAuditRecords().then(ended);
    await seconds(2.9);
    expect(ended).not.toHaveBeenCalled();
    await seconds(0.2);
    expect(ended).toHaveBeenCalled();
    expect(log.error).toHaveBeenCalledExactlyOnceWith(expect.any(String), undefined, { count: 2 });
  });

  it("waits for a gap report already on its way and drains records queued behind it", async () => {
    const { settleAuditRecords } = await import("../audit-backlog");
    const gap = Promise.withResolvers<void>();
    db.create.mockImplementation(async ({ data }: { data: Row }) => {
      if (data.action === "invalid") throw refusal("P2000");
      if (data.action === "audit.records_lost") await gap.promise;
      written.push(data);
    });
    await audit.auditSystemAction("invalid", {});
    await seconds(5);
    expect(db.create).toHaveBeenLastCalledWith({ data: expect.objectContaining({ action: "audit.records_lost" }) });
    const ended = vi.fn();
    const shutdown = settleAuditRecords().then(ended);
    await seconds(0);
    expect(ended).not.toHaveBeenCalled();
    db.create.mockRejectedValueOnce(new Error("offline"));
    await audit.auditSystemAction("later", {});
    gap.resolve();
    await shutdown;
    expect(written.map(row => row.action)).toEqual(["audit.records_lost", "later"]);
  });

  it("counts a gap still being reported at the deadline, even if its retry began during shutdown", async () => {
    const { settleAuditRecords } = await import("../audit-backlog");
    const writing = Promise.withResolvers<void>();
    const gap = Promise.withResolvers<void>();
    db.create.mockImplementation(async ({ data }: { data: Row }) => {
      if (data.action === "invalid") throw refusal("P2000");
      if (data.action === "audit.records_lost") return gap.promise;
      return writing.promise;
    });
    await audit.auditSystemAction("invalid", {});
    await seconds(4);
    const outstanding = audit.auditSystemAction("still.writing", {});
    const ended = vi.fn();
    const shutdown = settleAuditRecords().then(ended);
    await seconds(1);
    expect(db.create).toHaveBeenLastCalledWith({ data: expect.objectContaining({ action: "audit.records_lost" }) });
    log.error.mockClear();
    writing.resolve();
    await outstanding;
    await seconds(1);
    expect(ended).not.toHaveBeenCalled();
    await seconds(1);
    await shutdown;
    expect(log.error).toHaveBeenCalledExactlyOnceWith(expect.any(String), undefined, { count: 1 });
    gap.resolve();
  });

  it("tells what is lost while an earlier gap is being told, too", async () => {
    available = () => new Error("Can't reach database server");
    const lose = (rows: number) => Promise.all(Array.from({ length: rows }, (_, index) => audit.auditSystemAction("job.sweep", { index })));
    await lose(1_003);
    let told = 0;
    db.create.mockImplementation(async ({ data }: { data: Row }) => {
      if (told === 1) throw new Error("Can't reach database server");
      if (data.action === "audit.records_lost" && ++told === 1) { await lose(1_002); told = 2; }
      written.push(data);
    });
    await seconds(60);
    expect(written.filter(({ action }) => action === "audit.records_lost").map(({ detail }) => detail.count)).toEqual([3, 2]);
    expect(written.filter(({ action }) => action === "job.sweep")).toHaveLength(2_000);
  });
});
