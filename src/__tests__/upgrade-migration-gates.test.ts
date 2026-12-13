import { readFile } from "node:fs/promises";
import path from "node:path";
import { afterEach, describe, expect, it, vi } from "vitest";
import { matchesAppliedMigration } from "../../deploy/check-upgrade-migrations.mjs";

const text = (p: string) => readFile(path.resolve(p), "utf8");
afterEach(() => vi.unstubAllEnvs());

describe("AW6 restore and retention boundaries", () => {
  it("S6-P1-2: Compose config binds the lock directory to a named shared volume", async () => {
    const compose = await text("docker-compose.yml");
    const dir = compose.match(/VCH_RESTORE_LOCK_DIR: (\S+)/)?.[1];
    expect(dir).toBeDefined(); expect(compose).toContain(`app_backups:${dir}`);
  });
  // S6-P2-3 is exercised in backup/__tests__/offsite-catch-up.integration.test.ts
  // at the commit/S3 boundary; S6-P2-4 in backup/__tests__/vps-backup-service.test.ts
  // aborts the immediate transfer while verifying that the local file survives.
  it("S6-P2-8: old ledger digests match only the approved candidate bytes, including CRLF", async () => {
    const name = "20260713213000_team_scope_and_ticket_links", old = "9f3fc80218bd4541cf1a158229c8846d6d0d672f51275217faae8288955d73a0";
    const sql = (await text(`prisma/migrations/${name}/migration.sql`)).replaceAll("\r\n", "\n");
    for (const file of [sql, sql.replaceAll("\n", "\r\n")]) expect(matchesAppliedMigration(name, old, file)).toBe(true);
    expect(matchesAppliedMigration(name, old, sql + "\n")).toBe(false);
  });
  it("S6-P2-9: pending DDL is a distinct signal and the deploy gate precedes migrate deploy", async () => {
    const deploy = await text("deploy.sh");
    expect(deploy.indexOf("--signal-pending-ddl")).toBeGreaterThan(0);
    const migrate = deploy.indexOf("node scripts/release-migrate.mjs");
    expect(migrate).toBeGreaterThan(0);
    expect(deploy.indexOf("preflight == 75")).toBeLessThan(migrate);
    expect(deploy).toContain('inactive|failed) ;; *) echo "Pending migrations require offline cutover.');
  });
  it("S6-P2-10: every added and removed foreign key survives the actual CI exclusion regex", async () => {
    const pattern = (await text(".github/workflows/ci.yml")).match(/grep -Ev '([^']*Renamed[^']*)'/)![1]!;
    const excluded = new RegExp(pattern); for (const change of ["[+] Added", "[-] Removed"]) expect(excluded.test(`  ${change} foreign key on columns (id)`)).toBe(false);
  });
});
