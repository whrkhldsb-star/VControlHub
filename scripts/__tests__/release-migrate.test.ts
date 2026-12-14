// @vitest-environment node
import { spawnSync } from "node:child_process";
import { mkdirSync, mkdtempSync, readdirSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { createConnection } from "node:net";
import path from "node:path";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import {
  DEFAULT_LOCK_TIMEOUT_MS, MIGRATION_LOCK_KEY, acquireMigrationLock, entryPoint, lockTimeout, migrationState, parseOptions,
  releaseMigrate, runNode, snapshotName, snapshotsToPrune,
} from "../release-migrate.mjs";

type Query = { text: string; values?: unknown[]; query_timeout?: number };

let root: string;
let calls: string[];

beforeEach(() => {
  root = mkdtempSync(path.join(tmpdir(), "vch-release-migrate-"));
  for (const name of ["001_init", "002_links"]) {
    mkdirSync(path.join(root, "prisma", "migrations", name), { recursive: true });
    writeFileSync(path.join(root, "prisma", "migrations", name, "migration.sql"), "SELECT 1;");
  }
  calls = [];
  vi.spyOn(console, "log").mockImplementation(() => {});
  vi.spyOn(console, "warn").mockImplementation(message => { calls.push(`warn ${message}`); });
});
afterEach(() => {
  vi.restoreAllMocks();
  rmSync(root, { recursive: true, force: true });
});

/** A database whose ledger holds `applied`; the lock is free after `busyAttempts` tries. */
function database({ applied = ["001_init"] as string[] | null, busyAttempts = 0 } = {}) {
  let attempts = 0;
  const client = {
    query: vi.fn(async (request: Query | string, values?: unknown[]) => {
      const text = typeof request === "string" ? request : request.text;
      if (text.includes("pg_try_advisory_lock")) {
        calls.push("lock");
        return { rows: [{ acquired: ++attempts > busyAttempts }] };
      }
      if (text.includes("pg_catalog.pg_locks")) return { rows: [{ held: true }] };
      if (text.includes("to_regclass")) return { rows: [{ present: applied !== null, values }] };
      return { rows: (applied ?? []).map(migration_name => ({ migration_name })) };
    }),
    end: vi.fn(async () => { calls.push("unlock"); }),
    on: vi.fn(),
  };
  return client;
}

const step = (label: string, args: string[]) => `${label}: ${args.map(arg => path.isAbsolute(arg) ? path.relative(root, arg) : arg).join(" ")}`;

function deps(client: ReturnType<typeof database>, overrides: Record<string, unknown> = {}) {
  return {
    root,
    env: { BACKUP_DIR: path.join(root, "backups") } as Record<string, string | undefined>,
    connect: async () => client,
    review: vi.fn(async (options: { allowUnreviewed: boolean }) => { calls.push(`review allowUnreviewed=${options.allowUnreviewed}`); return true; }),
    run: vi.fn(async (label: string, args: string[], signal?: AbortSignal) => {
      signal?.throwIfAborted();
      calls.push(step(label, args));
      // backup.mjs writes the snapshot it was given.
      if (label === "pre-migration snapshot") writeFileSync(args[1]!, "dump");
    }),
    exists: (file: string) => !file.includes(`${path.sep}dist${path.sep}`) || file.endsWith("seed.js"),
    now: () => new Date("2026-12-12T08:09:10.123Z"),
    clock: { now: () => 0, sleep: async () => {} },
    ...overrides,
  };
}

const options = (argv: string[] = []) => parseOptions(argv);
const prisma = `prisma migrate deploy: ${path.join("node_modules", "prisma", "build", "index.js")} migrate deploy`;
const backfill = (strict = false) =>
  `job detail backfill: ${path.join("scripts", "backfill-job-detail-links.mjs")}${strict ? "" : " --defer-on-lock-failure"}`;

describe("release-migrate orchestration", () => {
  it("reviews, migrates and seeds under one lock, then backfills after releasing it", async () => {
    const client = database();
    await releaseMigrate(options(["--seed"]), deps(client));
    expect(calls).toEqual([
      "lock",
      "review allowUnreviewed=false",
      prisma,
      `seed: ${path.join("dist", "seed.js")}`,
      "unlock",
      backfill(),
    ]);
    const lock = client.query.mock.calls[0]![0] as Query;
    expect(lock.values).toEqual([...MIGRATION_LOCK_KEY]);
    expect(MIGRATION_LOCK_KEY[0]).toBeLessThan(45057);
  });

  it("passes the operator's unreviewed-migration override to the preflight only when requested", async () => {
    await releaseMigrate(options(["--allow-unreviewed"]), deps(database()));
    expect(calls).toContain("review allowUnreviewed=true");
    expect(calls).not.toContain(`seed: ${path.join("dist", "seed.js")}`);
  });

  it("makes backfill lock contention fatal only with --strict-backfill", async () => {
    await releaseMigrate(options(["--strict-backfill"]), deps(database()));
    expect(calls.at(-1)).toBe(backfill(true));
  });

  it.each([
    ["the preflight", "review"],
    ["the migration", "prisma migrate deploy"],
  ])("stops at %s, releases the lock and never seeds or backfills", async (_name, failing) => {
    const client = database();
    const failure = new Error(`${failing} failed`);
    const setup = deps(client);
    if (failing === "review") setup.review.mockRejectedValueOnce(failure);
    else setup.run.mockImplementation(async (label: string, args: string[]) => {
      calls.push(step(label, args));
      if (label === failing) throw failure;
    });
    await expect(releaseMigrate(options(["--seed"]), setup)).rejects.toBe(failure);
    expect(calls.at(-1)).toBe("unlock");
    expect(calls.some(call => call.startsWith("seed") || call.startsWith("job detail backfill"))).toBe(false);
  });

  it("fails a start that cannot get the lock in time without touching the database", async () => {
    let elapsed = 0;
    const client = database({ busyAttempts: Number.POSITIVE_INFINITY });
    const setup = deps(client, { clock: { now: () => elapsed, sleep: async (ms: number) => { elapsed += ms; } } });
    setup.env.VCH_MIGRATION_LOCK_TIMEOUT_MS = "1200";
    await expect(releaseMigrate(options(["--seed"]), setup)).rejects.toThrow(/held the lock for 1200 ms/);
    expect(setup.review).not.toHaveBeenCalled();
    expect(setup.run).not.toHaveBeenCalled();
    expect(client.end).toHaveBeenCalled();
  });

  it("seeds without migrating when only the seed is requested", async () => {
    const client = database();
    await releaseMigrate(options(["--skip-migrate", "--seed"]), deps(client));
    expect(calls).toEqual(["lock", `seed: ${path.join("dist", "seed.js")}`, "unlock"]);
  });

  it("aborts and awaits the final seed on session loss and leaves the outcome for reconciliation", async () => {
    const client = database();
    const setup = deps(client);
    setup.run.mockImplementation(async (label, _args, signal) => {
      calls.push(label);
      if (label !== "seed") return;
      const [, onError] = client.on.mock.calls.find(([event]) => event === "error")!;
      onError(new Error("connection lost"));
      expect(signal?.aborted).toBe(true);
      await Promise.resolve();
      calls.push("seed closed");
    });
    await expect(releaseMigrate(options(["--seed"]), setup)).rejects.toThrow(/connection lost.*uncertain.*reconcile/i);
    expect(calls.slice(-3)).toEqual(["seed", "seed closed", "unlock"]);
    expect(calls).not.toContain("job detail backfill");
  });

  it("terminates the CLI and its schema engine when the lock session ends", async () => {
    const client = database();
    const setup = deps(client);
    writeFileSync(path.join(root, "engine.cjs"), `
      process.on("SIGTERM", () => {});
      setTimeout(() => process.exit(), 15000);
      require("node:net").createServer(socket => socket.end()).listen(0, "127.0.0.1", function () {
        require("node:fs").writeFileSync("engine.port", String(this.address().port));
      });
    `);
    writeFileSync(path.join(root, "cli.cjs"), `
      require("node:child_process").spawn(process.execPath, ["engine.cjs"], { stdio: "ignore" });
    `);
    setup.run.mockImplementation(async (label, _args, signal) => {
      await runNode(label, ["cli.cjs"], root, signal);
    });
    const result = expect(releaseMigrate(options(["--seed"]), setup)).rejects.toThrow(/uncertain.*reconcile/i);
    const reachable = () => new Promise<boolean>(resolve => {
      const port = Number(readFileSync(path.join(root, "engine.port"), "utf8"));
      const socket = createConnection(port, "127.0.0.1");
      socket.once("connect", () => { socket.destroy(); resolve(true); });
      socket.once("error", () => resolve(false));
    });
    await vi.waitFor(async () => expect(await reachable()).toBe(true), { timeout: 5_000 });
    const [, onError] = client.on.mock.calls.find(([event]) => event === "error")!;
    onError(new Error("connection lost"));
    await result;
    await vi.waitFor(async () => expect(await reachable()).toBe(false));
    expect(setup.run).toHaveBeenCalledOnce();
    expect(client.end).toHaveBeenCalledOnce();
  }, 15_000);

  it("forwards operator termination signals to the child process tree before releasing the lock", async () => {
    const client = database();
    const setup = deps(client);
    writeFileSync(path.join(root, "engine-sig.cjs"), `
      setTimeout(() => process.exit(), 15000);
      require("node:net").createServer(socket => socket.end()).listen(0, "127.0.0.1", function () {
        require("node:fs").writeFileSync("engine-sig.port", String(this.address().port));
      });
    `);
    writeFileSync(path.join(root, "cli-sig.cjs"), `
      require("node:child_process").spawn(process.execPath, ["engine-sig.cjs"], { stdio: "ignore" });
    `);
    setup.run.mockImplementation(async (label, _args, signal) => {
      await runNode(label, ["cli-sig.cjs"], root, signal);
    });
    const result = expect(releaseMigrate(options(["--seed"]), setup)).rejects.toThrow(/interrupted by SIGTERM/i);
    const reachable = () => new Promise<boolean>(resolve => {
      const port = Number(readFileSync(path.join(root, "engine-sig.port"), "utf8"));
      const socket = createConnection(port, "127.0.0.1");
      socket.once("connect", () => { socket.destroy(); resolve(true); });
      socket.once("error", () => resolve(false));
    });
    await vi.waitFor(async () => expect(await reachable()).toBe(true), { timeout: 5_000 });
    process.emit("SIGTERM", "SIGTERM");
    await result;
    await vi.waitFor(async () => expect(await reachable()).toBe(false));
    expect(client.end).toHaveBeenCalledOnce();
  }, 15_000);

  it("refuses success when the last step silently loses the advisory lock", async () => {
    const client = database();
    const setup = deps(client);
    setup.run.mockImplementation(async () => { client.query.mockResolvedValueOnce({ rows: [{ held: false }] }); });
    await expect(releaseMigrate(options(["--skip-migrate", "--seed"]), setup)).rejects.toThrow(/no longer held.*uncertain/i);
  });

  it("refuses the next step once the session holding the lock has ended", async () => {
    const client = database();
    const setup = deps(client);
    setup.review.mockImplementation(async () => {
      const [, onError] = client.on.mock.calls.find(([event]) => event === "error")!;
      (onError as (error: Error) => void)(new Error("terminating connection"));
      return true;
    });
    await expect(releaseMigrate(options(), setup)).rejects.toThrow(/session holding the release migration lock ended: terminating connection/);
    expect(setup.run).not.toHaveBeenCalled();
  });
});

describe("pre-migration snapshot", () => {
  it.each(["20261212T080910Z", "20271212T080910Z"])("protects the recorded dump from an upgrade snapshot dated %s", async stamp => {
    const backups = path.join(root, "backups");
    mkdirSync(backups);
    writeFileSync(path.join(backups, `pre-upgrade-${stamp}.sql.gz`), "older");
    const setup = deps(database());
    setup.env.PRE_MIGRATE_BACKUP_KEEP = "1";
    const record = path.join(root, "snapshot-record");
    await releaseMigrate(options(["--pre-migrate-backup", "--snapshot-record", record]), setup);
    const file = readFileSync(record, "utf8").trim();
    expect(readFileSync(file, "utf8")).toBe("dump");
    expect(readdirSync(backups)).toEqual([path.basename(file)]);
  });

  it("stops before migration if the backup command succeeded without a dump", async () => {
    const setup = deps(database());
    setup.run.mockResolvedValueOnce(undefined);
    await expect(releaseMigrate(options(["--pre-migrate-backup"]), setup)).rejects.toThrow(/missing or empty/);
    expect(setup.run).toHaveBeenCalledTimes(1);
  });

  it("dumps a populated database with pending migrations before applying them and keeps the newest snapshots", async () => {
    const backups = path.join(root, "backups");
    mkdirSync(backups);
    for (const stamp of ["20261101T000000Z", "20261102T000000Z", "20261103T000000Z"]) writeFileSync(path.join(backups, `pre-migrate-${stamp}.sql.gz`), "");
    // Upgrades dumped the database under this name before the release migration took the snapshot: kept by the same count.
    writeFileSync(path.join(backups, "pre-upgrade-20261104T000000Z.sql.gz"), "");
    writeFileSync(path.join(backups, "vcontrolhub_20261101_000000.sql.gz"), "");
    const setup = deps(database());
    setup.env.PRE_MIGRATE_BACKUP_KEEP = "2";
    const record = path.join(root, "snapshot-record");
    await releaseMigrate(options(["--pre-migrate-backup", "--snapshot-record", record]), setup);
    const snapshot = path.join("backups", "pre-migrate-20261212T080910Z.sql.gz");
    expect(calls.slice(0, 4)).toEqual(["lock", "review allowUnreviewed=false",
      `pre-migration snapshot: ${path.join("scripts", "backup.mjs")} ${snapshot}`, prisma]);
    expect(readdirSync(backups).sort()).toEqual([
      "pre-migrate-20261212T080910Z.sql.gz", "pre-upgrade-20261104T000000Z.sql.gz", "vcontrolhub_20261101_000000.sql.gz",
    ]);
    // An installer that rolls back names the snapshot the database can be restored from.
    expect(readFileSync(record, "utf8")).toBe(`${path.join(root, snapshot)}\n`);
  });

  it.each<[string, string[] | null]>([
    ["a fresh database", null],
    ["a database that is already current", ["001_init", "002_links"]],
  ])("does not dump %s", async (_name, applied) => {
    await releaseMigrate(options(["--pre-migrate-backup"]), deps(database({ applied })));
    expect(calls.some(call => call.startsWith("pre-migration snapshot"))).toBe(false);
    expect(calls).toContain(prisma);
  });

  it("applies nothing when the snapshot fails and says how to opt out", async () => {
    const setup = deps(database());
    setup.run.mockImplementation(async (label: string, args: string[]) => {
      calls.push(step(label, args));
      if (label === "pre-migration snapshot") throw new Error("pre-migration snapshot failed (exit 1)");
    });
    await expect(releaseMigrate(options(["--pre-migrate-backup", "--seed"]), setup))
      .rejects.toThrow(/so no migration was applied.*SKIP_PRE_MIGRATE_BACKUP=true/);
    expect(calls).not.toContain(prisma);
    expect(calls.at(-1)).toBe("unlock");
  });

  it("migrates without a snapshot when SKIP_PRE_MIGRATE_BACKUP=true", async () => {
    const setup = deps(database());
    setup.env.SKIP_PRE_MIGRATE_BACKUP = "true";
    await releaseMigrate(options(["--pre-migrate-backup"]), setup);
    expect(calls.some(call => call.startsWith("pre-migration snapshot"))).toBe(false);
    expect(calls.some(call => call.includes("SKIP_PRE_MIGRATE_BACKUP=true"))).toBe(true);
  });

  it("names snapshots by UTC time and prunes both snapshot names by their timestamps with the entrypoint's keep rule", () => {
    expect(snapshotName(new Date("2027-01-02T03:04:05.678Z"))).toBe("pre-migrate-20270102T030405Z.sql.gz");
    const names = [
      "pre-migrate-20261101T000000Z.sql.gz", "pre-migrate-20261103T000000Z.sql.gz", "pre-upgrade-20261102T000000Z.sql.gz",
      "pre-upgrade-latest.sql.gz", "vcontrolhub_20261101_000000.sql.gz", "notes.txt",
    ];
    expect(snapshotsToPrune(names, "1")).toEqual(["pre-upgrade-20261102T000000Z.sql.gz", "pre-migrate-20261101T000000Z.sql.gz"]);
    expect(snapshotsToPrune(names, "0")).toEqual(["pre-upgrade-20261102T000000Z.sql.gz", "pre-migrate-20261101T000000Z.sql.gz"]);
    expect(snapshotsToPrune(names, "2")).toEqual(["pre-migrate-20261101T000000Z.sql.gz"]);
    expect(snapshotsToPrune(names, "many")).toEqual([]);
    expect(snapshotsToPrune(names, undefined)).toEqual([]);
  });
});

describe("release-migrate inputs", () => {
  it("reads the migration state from the ledger in the application schema", async () => {
    const client = database({ applied: ["001_init"] });
    await expect(migrationState(client, 'tenant"a', ["001_init", "002_links"])).resolves.toBe("pending");
    expect(client.query.mock.calls[0]![1]).toEqual(['"tenant""a"._prisma_migrations']);
    await expect(migrationState(database({ applied: [] }), "public", ["001_init"])).resolves.toBe("fresh");
    await expect(migrationState(database({ applied: ["001_init"] }), "public", ["001_init"])).resolves.toBe("current");
  });

  it("retries the lock with a shrinking query deadline", async () => {
    let elapsed = 0;
    const client = database({ busyAttempts: 2 });
    await acquireMigrationLock(client, 5000, { now: () => elapsed, sleep: async (ms: number) => { elapsed += ms; } });
    const deadlines = client.query.mock.calls.map(([request]) => (request as Query).query_timeout!);
    expect(deadlines).toHaveLength(3);
    expect(deadlines[1]).toBeLessThan(deadlines[0]!);
    expect(deadlines[2]).toBeLessThan(deadlines[1]!);
  });

  it("bounds the lock wait at 30 seconds unless configured", () => {
    expect(lockTimeout({})).toBe(DEFAULT_LOCK_TIMEOUT_MS);
    expect(DEFAULT_LOCK_TIMEOUT_MS).toBe(30_000);
    expect(lockTimeout({ VCH_MIGRATION_LOCK_TIMEOUT_MS: "120000" })).toBe(120_000);
    for (const value of ["0", "-1", "1.5", "soon", "3600001"]) {
      expect(() => lockTimeout({ VCH_MIGRATION_LOCK_TIMEOUT_MS: value })).toThrow(/VCH_MIGRATION_LOCK_TIMEOUT_MS/);
    }
  });

  it("runs the built entry point and falls back to the source tree", () => {
    expect(entryPoint("/r", "dist/seed.js", "prisma/seed.ts", () => true)).toEqual([path.join("/r", "dist/seed.js")]);
    expect(entryPoint("/r", "dist/seed.js", "prisma/seed.ts", (file: string) => file.endsWith(".ts")))
      .toEqual(["--import", "tsx", path.join("/r", "prisma/seed.ts")]);
    expect(() => entryPoint("/r", "dist/seed.js", "prisma/seed.ts", () => false)).toThrow(/neither dist\/seed.js nor prisma\/seed.ts/);
  });

  it("accepts only coherent flag combinations", () => {
    expect(parseOptions(["--seed", "--pre-migrate-backup"])).toMatchObject({ seed: true, preMigrateBackup: true, skipMigrate: false });
    expect(() => parseOptions(["--skip-migrate"])).toThrow(/add --seed/);
    expect(() => parseOptions(["--skip-migrate", "--seed", "--allow-unreviewed"])).toThrow(/cannot be combined/);
    expect(() => parseOptions(["--force"])).toThrow();
    expect(parseOptions(["--cost-ledger"])).toEqual(parseOptions([]));
    expect(parseOptions(["--cost-ledger", "--seed"])).toEqual(parseOptions(["--seed"]));
    expect(parseOptions(["--pre-migrate-backup", "--backup-dir", "/srv/backups", "--snapshot-record", "/tmp/record"]))
      .toMatchObject({ preMigrateBackup: true, backupDir: "/srv/backups", snapshotRecord: "/tmp/record" });
    expect(() => parseOptions(["--backup-dir", "/srv/backups"])).toThrow(/add --pre-migrate-backup/);
  });

  it("rejects an unknown flag before connecting to any database", () => {
    const result = spawnSync(process.execPath, [path.resolve("scripts/release-migrate.mjs"), "--allow-destructive"], {
      encoding: "utf8", env: { ...process.env, DATABASE_URL: "postgresql://nobody@127.0.0.1:1/none" },
    });
    expect(result.status).toBe(1);
    expect(result.stderr).toContain("[release-migrate]");
  });
});
