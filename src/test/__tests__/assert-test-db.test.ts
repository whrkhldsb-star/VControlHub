// @vitest-environment node
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";

import { assertDisposableTestDatabase } from "../assert-test-db";

describe("disposable test database guard", () => {
  beforeEach(() => {
    for (const name of ["PGHOST", "PGDATABASE", "PGUSER"]) vi.stubEnv(name, undefined);
  });
  afterEach(() => vi.unstubAllEnvs());

  it.each([
    "postgresql://postgres:postgres@127.0.0.1:5432/vcontrolhub_ci_test",
    "postgresql://postgres:postgres@localhost:5432/vcontrolhub_test",
    "postgresql://postgres:postgres@[::1]:5432/vcontrolhub_migrate_ci_test?schema=fixture",
    // A host parameter naming a Unix socket directory still connects on this machine.
    "postgresql://postgres@localhost/vcontrolhub_test?host=/var/run/postgresql",
    "postgresql://localhost/fixture_test?application_name=unit test&host=/var/run/postgresql",
    "postgresql://localhost/fixture_test?host=%2Fvar%2Frun%2Fpostgresql",
    "socket:/var/run/postgresql?db=vcontrolhub_test",
    `postgresql://localhost/${"x".repeat(58)}_test`,
  ])("accepts %s", (url) => {
    expect(assertDisposableTestDatabase(url).href).toBe(new URL(url).href);
  });

  it.each([
    ["a remote host", "postgresql://postgres:postgres@db.example.com:5432/vcontrolhub_test"],
    ["a private address", "postgresql://postgres:postgres@10.0.0.5:5432/vcontrolhub_test"],
    ["a database not named *_test", "postgresql://postgres:postgres@127.0.0.1:5432/vcontrolhub"],
    ["a name that only contains test", "postgresql://postgres:postgres@127.0.0.1:5432/vcontrolhub_test_copy"],
    ["a suffix PostgreSQL would truncate", `postgresql://localhost/${"x".repeat(59)}_test`],
    ["the CI placeholder", "postgresql://postgres:postgres@127.0.0.1:5432/vcontrolhub_ci_placeholder"],
    // node-postgres connects to the host parameter, not to the loopback host in the URL.
    ["a host parameter that overrides a loopback host", "postgresql://postgres@127.0.0.1:5432/vcontrolhub_test?host=db.example.com"],
    ["a socket URL for a database not named *_test", "socket:/var/run/postgresql?db=vcontrolhub"],
    ["a second host overriding the first", "postgresql://localhost/vch_test?host=localhost&host=db.example.com"],
    ["a repeated encoded parameter", "postgresql://localhost/vch_test?host=localhost&%68ost=localhost"],
    ["an encoded host override after a space", "postgresql://localhost/fixture_test?application_name=unit test&h%6fst=other.invalid"],
    ["an encoded query key even on loopback", "postgresql://localhost/fixture_test?h%6fst=localhost"],
    ["different raw and serialized socket hosts", "postgresql://localhost/fixture_test?application_name=unit test&host=%2Fvar%2Frun%2Fpostgresql"],
    ["a query user overriding the default database", "postgresql://fixture_test@localhost?user=non_test"],
    ["a database alias", "postgresql://localhost/vch_test?dbname=live"],
    ["a duplicate socket database", "socket:/tmp?db=vch_test&db=live"],
  ])("refuses %s", (_case, url) => {
    expect(() => assertDisposableTestDatabase(url)).toThrow(/_test/);
  });

  it("follows PGHOST and PGDATABASE where the URL leaves the host or the database out, as node-postgres does", () => {
    const hostless = "postgresql:///vcontrolhub_test";
    expect(assertDisposableTestDatabase(hostless).href).toBe(new URL(hostless).href);
    vi.stubEnv("PGHOST", "db.example.com");
    expect(() => assertDisposableTestDatabase(hostless)).toThrow(/db\.example\.com/);
    // Credentials with the host left out: node-postgres reads it too, and connects to PGHOST.
    expect(() => assertDisposableTestDatabase("postgresql://postgres@/vcontrolhub_test")).toThrow(/db\.example\.com/);
    vi.stubEnv("PGHOST", "/run/postgresql");
    expect(assertDisposableTestDatabase("postgresql://postgres@/vcontrolhub_test").searchParams.get("host")).toBe("/run/postgresql");
    const nameless = "postgresql://postgres@127.0.0.1:5432";
    expect(() => assertDisposableTestDatabase(nameless)).toThrow(/postgres/);
    vi.stubEnv("PGUSER", "live");
    expect(() => assertDisposableTestDatabase("postgresql://localhost")).toThrow(/live/);
    vi.stubEnv("PGUSER", "fixture_test");
    expect(() => assertDisposableTestDatabase("postgresql://localhost")).not.toThrow();
    vi.stubEnv("PGDATABASE", "vcontrolhub");
    expect(() => assertDisposableTestDatabase(nameless)).toThrow(/\/vcontrolhub:/);
    vi.stubEnv("PGDATABASE", "vcontrolhub_test");
    expect(assertDisposableTestDatabase(nameless).href).toBe(new URL(nameless).href);
  });

  it("refuses a missing or malformed DATABASE_URL", () => {
    expect(() => assertDisposableTestDatabase("")).toThrow(/DATABASE_URL/);
    expect(() => assertDisposableTestDatabase("not a url")).toThrow(/DATABASE_URL/);
  });
});
