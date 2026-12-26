import { describe, expect, it } from "vitest";

import { startOfDayInAppTimeZone } from "@/lib/datetime/time-zone";
import { buildPortableDeploymentPackage } from "@/lib/deploy-export/service";

it("runs portable migration and seed in production and rejects demo mode before building", () => {
  const { files, manifest } = buildPortableDeploymentPackage();
  expect(manifest.dangerousEnvFlags).toContain("DEMO_MODE");
  expect(files["env.production.example"]).toContain('DEMO_MODE="false"');
  const script = files["deploy.sh"];
  expect(script).toContain('[ "${DEMO_MODE:-false}" != true ]');
  expect(script.indexOf("DEMO_MODE is unsafe for production")).toBeLessThan(script.indexOf("npm ci"));
  expect(script).toContain("NODE_ENV=production node scripts/release-migrate.mjs --pre-migrate-backup --seed");
});

describe("restore lock and dst dates", () => {
  it("Shard 5 P2-7 & P2-18: deploy-export publishes PID + checks .restore.lock, and DST midnight-skip dates resolve cleanly", () => {
    const pkg = buildPortableDeploymentPackage({ domain: "panel.example.org", appName: "myhub" });
    const script = pkg.files["deploy.sh"];
    expect(script).toContain('printf "%s\\n" "$$" > "$DEPLOY_LOCK"');
    expect(script).toContain("$RESTORE_LOCK/owner");
    expect(script).toContain('[ -e "$APP_DIR/.restore-files.jsonl" ]');

    // America/Santiago springs forward from 00:00 -> 01:00 on 2026-09-06 (midnight does not exist)
    const instant = startOfDayInAppTimeZone(new Date("2026-09-06T15:00:00Z"), "America/Santiago");
    expect(instant).toBeInstanceOf(Date);
    expect(Number.isNaN(instant.getTime())).toBe(false);
    expect(instant.toISOString()).toBe("2026-09-06T04:00:00.000Z");
  });
});
