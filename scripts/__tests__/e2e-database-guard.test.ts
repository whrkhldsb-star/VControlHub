// @vitest-environment node
import { existsSync } from "node:fs";
import { Client } from "pg";
import { afterEach, describe, expect, it, vi } from "vitest";

import globalSetup from "../../e2e/global-setup";
import { fixtureNames, isDedicatedE2eDatabase, isolatedConnectionString } from "../../e2e/helpers/isolated-account";

describe("the database the e2e account may be created in", () => {
  const url = (name: string, host = "127.0.0.1") => `postgresql://app:secret@${host}:5432/${name}`;

  it("is one made for tests, by its name", () => {
    expect(isDedicatedE2eDatabase(url("vcontrolhub_test"), false)).toBe(true);
    expect(isDedicatedE2eDatabase(url("vcontrolhub_e2e_test"), false)).toBe(true);
    expect(isDedicatedE2eDatabase(url("vch_audit_2026"), false)).toBe(true);
    expect(isDedicatedE2eDatabase(url("vch-browser-test") + "?schema=public", false)).toBe(true);
    expect(isDedicatedE2eDatabase(url("vcontrolhub_test", "localhost"), false)).toBe(true);
    expect(isDedicatedE2eDatabase(url("vcontrolhub_test", "[::1]"), false)).toBe(true);
  });

  it("is not the database of an installation, loopback or not", () => {
    expect(isDedicatedE2eDatabase(url("vcontrolhub"), false)).toBe(false);
    expect(isDedicatedE2eDatabase(url("vcontrolhub_prod"), false)).toBe(false);
    expect(isDedicatedE2eDatabase(url("postgres"), false)).toBe(false);
    expect(isDedicatedE2eDatabase(url("latest"), false)).toBe(false);
    expect(isDedicatedE2eDatabase(url("auditor"), false)).toBe(false);
    expect(isDedicatedE2eDatabase(url("x".repeat(63) + "_test"), false)).toBe(false);
    // The CI database only counts where CI says so.
    expect(isDedicatedE2eDatabase(url("vcontrolhub_ci"), false)).toBe(false);
    expect(isDedicatedE2eDatabase(url("vcontrolhub_ci"), true)).toBe(true);
    expect(isDedicatedE2eDatabase(url("vcontrolhub_ci_copy"), true)).toBe(false);
  });

  it("is never a remote one, whatever its name", () => {
    expect(isDedicatedE2eDatabase(url("vcontrolhub_test", "db.internal"), false)).toBe(false);
    expect(isDedicatedE2eDatabase(url("vcontrolhub_ci", "10.0.0.5"), true)).toBe(false);
  });

  it("rejects malformed URLs and connection overrides before opening a client", () => {
    const local = url("vch_test");
    for (const query of ["host=db.internal", "h%6fst=db.internal", "port=5433", "dbname=live", "host=db.internal&host=localhost"]) {
      expect(isDedicatedE2eDatabase(`${local}?${query}`)).toBe(false);
    }
    expect(isDedicatedE2eDatabase(local.replace("postgresql:", "https:"))).toBe(false);
    expect(isDedicatedE2eDatabase(url("bad%_test"))).toBe(false);
    expect(isDedicatedE2eDatabase("invalid")).toBe(false);
  });

  it("only matches users, file trees and media from the current run", () => {
    const names = fixtureNames("0123456789ab");
    const other = fixtureNames("abcdef987654");
    const pattern = new RegExp(names.usernamePattern);
    expect(pattern.test(`${names.user}${Date.now()}`)).toBe(true);
    expect(pattern.test(`${other.user}${Date.now()}`)).toBe(false);
    expect(pattern.test(`qa_${Date.now()}`)).toBe(false);
    expect(pattern.test("qa_team")).toBe(false);
    expect(pattern.test("qa_lead_zhang")).toBe(false);
    expect(pattern.test("xqa_1700000000000")).toBe(false);
    const path = new RegExp(names.pathPattern);
    for (const folder of [names.media, names.files + "123"]) {
      expect(names.directory.test(folder)).toBe(true);
      expect(path.test(folder)).toBe(true);
      expect(path.test(folder + "/nested/file")).toBe(true);
      expect(path.test(folder + "-other/file")).toBe(false);
    }
    for (const folder of ["qa-media", "qa-files-123", other.media, other.files + "123"]) {
      expect(names.directory.test(folder)).toBe(false);
      expect(path.test(folder + "/file")).toBe(false);
    }
    expect(() => fixtureNames(".*")).toThrow("Invalid E2E fixture run");
  });
});

describe("Playwright isolated fixture lifecycle", () => {
  afterEach(() => {
    vi.restoreAllMocks();
    vi.unstubAllEnvs();
  });

  function fixture(failure?: "setup" | "ownership" | "username") {
    vi.stubEnv("E2E_ISOLATED_ACCOUNT", "1");
    vi.stubEnv("DATABASE_URL", "postgresql://app@127.0.0.1:5432/vch_test");
    vi.stubEnv("E2E_PASS", "");
    vi.stubEnv("E2E_FIXTURE_RUN", undefined);
    vi.spyOn(process, "loadEnvFile").mockImplementation(() => {});
    vi.spyOn(Client.prototype, "connect").mockImplementation(async () => {});
    vi.spyOn(Client.prototype, "end").mockImplementation(async () => {});
    const state = { storage: "", statements: [] as string[] };
    vi.spyOn(Client.prototype, "query").mockImplementation(async (sql, values) => {
      state.statements.push(sql);
      if (sql.startsWith("SELECT t.id")) return { rows: [{ id: "team" }] };
      if (sql.startsWith('INSERT INTO "User"') && failure === "username") return { rowCount: 0 };
      if (sql.startsWith('INSERT INTO "StorageNode"')) {
        state.storage = values[3];
        if (failure === "setup") throw new Error("insert failed");
      }
      if (sql.includes("FOR UPDATE")) {
        expect(values[1]).toBe(state.storage);
        return { rowCount: failure === "ownership" ? 0 : 1 };
      }
      return { rows: [], rowCount: 1 };
    });
    return state;
  }

  it("checks the isolated account flag and database before opening a fixture connection", () => {
    fixture();
    const database = process.env.DATABASE_URL!;
    expect(isolatedConnectionString()).toBe(database);
    vi.stubEnv("E2E_ISOLATED_ACCOUNT", "0");
    expect(isolatedConnectionString).toThrow("Isolated E2E account required");
    vi.stubEnv("E2E_ISOLATED_ACCOUNT", "1");
    vi.stubEnv("DATABASE_URL", database.replace("vch_test", "latest"));
    expect(isolatedConnectionString).toThrow("loopback PostgreSQL database");
    expect(Client.prototype.connect).not.toHaveBeenCalled();
  });

  it("cleans the original database and directory only after the suite runs", async () => {
    const state = fixture();
    const teardown = await globalSetup();
    expect(existsSync(state.storage)).toBe(true);
    expect(state.statements.at(-1)).toBe("COMMIT");
    expect(process.env.E2E_PASS).toMatch(/^[a-f0-9]{48}$/);
    vi.stubEnv("DATABASE_URL", "postgresql://app@127.0.0.1:5432/production");
    await teardown!();
    expect(state.statements).toContainEqual(expect.stringContaining('DELETE FROM "StorageNode"'));
    expect(state.statements.at(-1)).toBe("COMMIT");
    expect(existsSync(state.storage)).toBe(false);
  });

  it("rolls back setup and removes the temporary directory without deleting database rows", async () => {
    const state = fixture("setup");
    await expect(globalSetup()).rejects.toThrow("insert failed");
    expect(state.storage).toBeTruthy();
    expect(existsSync(state.storage)).toBe(false);
    expect(state.statements.at(-1)).toBe("ROLLBACK");
    expect(state.statements.join(" ")).not.toContain("DELETE FROM");
  });

  it("refuses to take over a matching username with another account ID", async () => {
    const state = fixture("username");
    await expect(globalSetup()).rejects.toThrow("unrelated account");
    expect(state.statements.at(-1)).toBe("ROLLBACK");
    expect(state.statements.join(" ")).not.toContain("DELETE FROM");
  });

  it("preserves a replacement fixture and still releases this run's directory", async () => {
    const state = fixture("ownership");
    const teardown = await globalSetup();
    await expect(teardown!()).rejects.toThrow("ownership changed");
    expect(state.statements.at(-1)).toBe("ROLLBACK");
    expect(state.statements.join(" ")).not.toContain("DELETE FROM");
    expect(existsSync(state.storage)).toBe(false);
  });
});
