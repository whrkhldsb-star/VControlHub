// @vitest-environment node
import { describe, expect, it } from "vitest";

import { assertDisposableTestDatabase } from "../assert-test-db";

describe("disposable test database guard", () => {
  it.each([
    "postgresql://postgres:postgres@127.0.0.1:5432/vcontrolhub_ci_test",
    "postgresql://postgres:postgres@localhost:5432/vcontrolhub_test",
    "postgresql://postgres:postgres@[::1]:5432/vcontrolhub_migrate_ci_test?schema=fixture",
  ])("accepts %s", (url) => {
    expect(assertDisposableTestDatabase(url).href).toBe(new URL(url).href);
  });

  it.each([
    ["a remote host", "postgresql://postgres:postgres@db.example.com:5432/vcontrolhub_test"],
    ["a private address", "postgresql://postgres:postgres@10.0.0.5:5432/vcontrolhub_test"],
    ["a database not named *_test", "postgresql://postgres:postgres@127.0.0.1:5432/vcontrolhub"],
    ["a name that only contains test", "postgresql://postgres:postgres@127.0.0.1:5432/vcontrolhub_test_copy"],
    ["the CI placeholder", "postgresql://postgres:postgres@127.0.0.1:5432/vcontrolhub_ci_placeholder"],
  ])("refuses %s", (_case, url) => {
    expect(() => assertDisposableTestDatabase(url)).toThrow(/_test/);
  });

  it("refuses a missing or malformed DATABASE_URL", () => {
    expect(() => assertDisposableTestDatabase("")).toThrow(/DATABASE_URL/);
    expect(() => assertDisposableTestDatabase("not a url")).toThrow(/DATABASE_URL/);
  });
});
