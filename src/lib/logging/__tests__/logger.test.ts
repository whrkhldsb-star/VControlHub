import { afterEach, describe, expect, it, vi } from "vitest";

import { createLogger, logError, redactSensitiveValue } from "@/lib/logging";

const ORIGINAL_ENV = process.env.NODE_ENV;

afterEach(() => {
  vi.restoreAllMocks();
  vi.unstubAllEnvs();
  Reflect.set(process.env, "NODE_ENV", ORIGINAL_ENV);
});

describe("logging", () => {
  it("redacts sensitive keys and secret-looking values recursively", () => {
    const redacted = redactSensitiveValue({
      username: "admin",
      password: "REDACTED_PASSWORD_PLACEHOLDER",
      nested: {
        token: "token-value",
        privateKey: "TEST_SSH_PRIVATE_KEY_PLACEHOLDER",
        databaseUrl: "postgresql://REDACTED_DATABASE_URL_PLACEHOLDER",
      },
      list: [{ authorization: "Bearer abc123" }],
    secrets: ["plain-secret-value"],
    });

    expect(redacted).toEqual({
      username: "admin",
      password: "[REDACTED]",
      nested: {
        token: "[REDACTED]",
        privateKey: "[REDACTED]",
        databaseUrl: "[REDACTED]",
      },
      list: [{ authorization: "[REDACTED]" }],
    secrets: "[REDACTED]",
    });
  });

  it("logs exact nested integers while redacting sensitive fields", () => {
    expect("toJSON" in BigInt.prototype).toBe(false);
    const logSpy = vi.spyOn(console, "log").mockImplementation(() => undefined);
    const max = BigInt(Number.MAX_SAFE_INTEGER);
    createLogger("sync").info("indexed", {
      size: BigInt(42), token: max, list: [max, -max, { before: -max - BigInt(2), after: max + BigInt(1) }],
    });
    expect(JSON.parse(String(logSpy.mock.calls[0]?.[0])).context).toEqual({
      size: 42, token: "[REDACTED]",
      list: [Number.MAX_SAFE_INTEGER, Number.MIN_SAFE_INTEGER, { before: "-9007199254740993", after: "9007199254740992" }],
    });
  });

  it("logs handled errors in production without leaking sensitive context", () => {
    vi.stubEnv("NODE_ENV", "production");
    const errorSpy = vi.spyOn(console, "error").mockImplementation(() => undefined);
    const logger = createLogger("test-api");

    logger.error("request failed", new Error("database password=REDACTED_PASSWORD_PLACEHOLDER"), {
      password: "REDACTED_PASSWORD_PLACEHOLDER",
      databaseUrl: "postgresql://REDACTED_DATABASE_URL_PLACEHOLDER",
      safe: "kept",
    });

    expect(errorSpy).toHaveBeenCalledTimes(1);
    const serialized = JSON.stringify(errorSpy.mock.calls[0]);
    expect(serialized).toContain("test-api");
    expect(serialized).toContain("request failed");
    expect(serialized).toContain("kept");
    expect(serialized).not.toContain("REDACTED_PASSWORD_PLACEHOLDER");
    expect(serialized).not.toContain("postgresql://REDACTED_DATABASE_URL_PLACEHOLDER");
  });

  it.each([
    ["/api/share/path-credential?token=another-credential", "/api/share/[REDACTED]"],
    ["/share/path-credential", "/share/[REDACTED]"],
    ["/quick-services?reveal=reveal-credential&other=another-credential", "/quick-services"],
  ])("removes credentials from rejected requests to %s in production", async (target, path) => {
    vi.stubEnv("NODE_ENV", "production");
    const { sanitizedRequestPath } = await import("../index");
    const spy = vi.spyOn(console, "error").mockImplementation(() => undefined);
    const error = new Error(`Failed GET ${target}`);
    createLogger("server").error(`rejected ${target}`, error, {
      path: sanitizedRequestPath(target), method: "GET", requestId: "req-1", nested: { url: target },
    });
    const line = String(spy.mock.calls[0]?.[0]);
    expect(line).not.toContain("-credential");
    expect(JSON.parse(line).context).toMatchObject({ path, method: "GET", requestId: "req-1" });
    expect(JSON.parse(line).error).not.toHaveProperty("stack");
  });

  it("keeps the error when logError receives a scope message first", () => {
    const errorSpy = vi.spyOn(console, "error").mockImplementation(() => undefined);

    logError("image-bed:upload", new Error("mkdir EROFS /legacy/path"));

    const payload = JSON.parse(String(errorSpy.mock.calls[0]?.[0]));
    expect(payload.message).toBe("image-bed:upload");
    expect(payload.error).toEqual(
      expect.objectContaining({ message: "mkdir EROFS /legacy/path" }),
    );
  });
});
