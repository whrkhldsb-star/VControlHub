import { beforeEach, describe, expect, it, vi } from "vitest";

const { findUniqueMock } = vi.hoisted(() => ({
  findUniqueMock: vi.fn(),
}));

vi.mock("@/lib/db", () => ({
  prisma: {
    setting: {
      findUnique: findUniqueMock,
    },
  },
}));

import { maskSecretsOnly } from "../output-masker";
import {
  getMaskOutputAtRestSetting,
  invalidateMaskOutputAtRestCache,
  maskOutputAtRestFor,
} from "../output-masker-settings";

describe("output masking at rest (INV-M1)", () => {
  beforeEach(() => {
    findUniqueMock.mockReset();
    invalidateMaskOutputAtRestCache();
  });

  it("masks secrets WITHOUT truncating long logs over 8,000 characters", () => {
    const padding = "x".repeat(12_000);
    const raw = `${padding}\nAPI_KEY=supersecretvalue123\nVCH_CONFIG_RESULT {"status":"applied"}`;
    const masked = maskSecretsOnly(raw);
    expect(masked).not.toBeNull();
    expect(masked!.length).toBeGreaterThan(12_000);
    expect(masked).toContain("API_KEY=[REDACTED]");
    expect(masked).not.toContain("supersecretvalue123");
    expect(masked).toContain('VCH_CONFIG_RESULT {"status":"applied"}');
  });

  it("defaults to true when setting row is absent and masks both stdout and stderr", async () => {
    findUniqueMock.mockResolvedValueOnce(null);
    const out = await maskOutputAtRestFor({
      stdout: "Bearer eyJhbGciOiJIUzI1NiIsInR5cCI6IkpXVCJ9.payload.sig",
      stderr: "postgres://admin:topsecret@10.0.0.1:5432/prod",
    });
    expect(out.stdout).toContain("Bearer [REDACTED]");
    expect(out.stdout).not.toContain("eyJhbGciOiJIUzI1NiIsInR5cCI6IkpXVCJ9");
    expect(out.stderr).toBe("postgres://admin:[REDACTED]@10.0.0.1:5432/prod");
  });

  it("fails closed to true on DB error or corrupt stored value", async () => {
    findUniqueMock.mockRejectedValueOnce(new Error("db down"));
    expect(await getMaskOutputAtRestSetting({ fresh: true })).toBe(true);

    findUniqueMock.mockResolvedValueOnce({ value: "invalid-bool" });
    expect(await getMaskOutputAtRestSetting({ fresh: true })).toBe(true);
  });

  it("passes raw output through only when explicitly disabled (false) and respects cache invalidation", async () => {
    findUniqueMock.mockResolvedValueOnce({ value: "false" });
    const unmasked = await maskOutputAtRestFor({
      stdout: "API_KEY=plain_secret_value",
      stderr: null,
    });
    expect(unmasked.stdout).toBe("API_KEY=plain_secret_value");

    invalidateMaskOutputAtRestCache();
    findUniqueMock.mockResolvedValueOnce({ value: "true" });
    const remasked = await maskOutputAtRestFor({
      stdout: "API_KEY=plain_secret_value",
      stderr: null,
    });
    expect(remasked.stdout).toBe("API_KEY=[REDACTED]");
  });
});
