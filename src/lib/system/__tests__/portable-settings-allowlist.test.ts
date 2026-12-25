// @vitest-environment node
import { describe, expect, it, vi } from "vitest";
import type { Prisma } from "@prisma/client";
import { INTERNAL_SETTING_KEYS, INTERNAL_SETTING_PREFIXES, isInternalSettingKey } from "@/lib/settings/internal-keys";
import { isPortableSettingKey, PORTABLE_SETTING_KEYS } from "@/lib/settings/portable-keys";
import { VALID_SETTING_KEYS } from "@/lib/settings/schema";
import { exportSettings } from "@/lib/system/export-collectors";
import { writableSetting } from "@/lib/system/import-config-plan";

vi.mock("@/lib/db", () => ({ prisma: {} }));

/**
 * A portable export carries the public settings registry and nothing else. The export filtered the table with a
 * list of private prefixes, which missed the offsite prune intents and the dirty cost-snapshot days: process
 * state of one installation travelled in the file. Unknown keys must not travel either.
 */
const privateRows = [
  { key: "backup-prune.pending.0f0f.abab", value: "{\"key\":\"backups/a.tar\"}" },
  { key: "cost.snapshot.dirty.2026-12-01", value: "1" },
  { key: "agent.install.srv1", value: "1700000000000.hmac.unified" },
  { key: "file-agent-write:srv1:call1", value: "share:sh1:hash" },
  { key: "quick-service.reveal.abc", value: "{}" },
  { key: "ai.ops.providerBinding", value: "{}" },
  { key: "custom.unknown.flag", value: "on" },
  { key: "PLATFORM.NAME", value: "shouted" },
];
const publicRows = [
  { key: "platform.name", value: "VControlHub" },
  { key: "smtp.host", value: "mail.example.com" },
];

function settingsDb(rows: Array<{ key: string; value: string }>, honourFilter: boolean) {
  const findMany = vi.fn(async (query: { where: { key: { in: string[] } }; take: number; skip: number; cursor?: { key: string } }) => {
    const visible = honourFilter ? rows.filter((row) => query.where.key.in.includes(row.key)) : rows;
    const sorted = [...visible].sort((a, b) => a.key.localeCompare(b.key));
    const start = query.cursor ? sorted.findIndex((row) => row.key === query.cursor!.key) + query.skip : 0;
    return sorted.slice(start, start + query.take);
  });
  return { db: { setting: { findMany } } as unknown as Prisma.TransactionClient, findMany };
}

describe("portable settings allowlist", () => {
  it.each(["standard", "full"] as const)("carries current navigation choices in a %s configuration", async (mode) => {
    const key = "navigation.hiddenPages";
    const { db } = settingsDb([{ key, value: "/retired,/docker,/media" }], true);
    const rows = await exportSettings(mode, "global", db);
    expect(rows).toEqual([{ key, value: "/media,/docker" }]);
    expect(writableSetting(rows[0]!, mode)).toBe(true);
  });

  it("never exports a private or unknown row, even when the database returns one", async () => {
    for (const honourFilter of [true, false]) {
      const { db, findMany } = settingsDb([...privateRows, ...publicRows], honourFilter);
      const exported = await exportSettings("full", "global", db);
      expect(exported.map((row) => row.key).sort()).toEqual(["platform.name", "smtp.host"]);
      const allowed = findMany.mock.calls[0]![0].where.key.in;
      for (const row of privateRows) expect(allowed).not.toContain(row.key);
    }
  });

  it("queries exactly the public registry", async () => {
    const { db, findMany } = settingsDb(publicRows, true);
    await exportSettings("standard", "global", db);
    expect([...findMany.mock.calls[0]![0].where.key.in].sort()).toEqual([...PORTABLE_SETTING_KEYS].sort());
  });

  it("refuses the same rows on import", () => {
    for (const row of privateRows) expect(writableSetting(row, "full")).toBe(false);
    for (const row of publicRows) expect(writableSetting(row, "full")).toBe(true);
  });

  it("keeps the private registry disjoint from the public one", () => {
    expect(INTERNAL_SETTING_PREFIXES).toEqual(expect.arrayContaining(["cost.snapshot.dirty."]));
    expect(VALID_SETTING_KEYS.filter(isInternalSettingKey)).toEqual([]);
    for (const key of INTERNAL_SETTING_KEYS) expect(isPortableSettingKey(key)).toBe(false);
    expect(PORTABLE_SETTING_KEYS).toEqual(VALID_SETTING_KEYS);
  });
});
