import { scryptSync } from "crypto";
import { afterEach, expect, it, vi } from "vitest";
import { decrypt, encrypt } from "../service";

vi.mock("crypto", async importOriginal => ({
  ...await importOriginal<typeof import("crypto")>(),
  scryptSync: vi.fn(() => Buffer.alloc(32)),
}));

afterEach(() => { vi.unstubAllEnvs(); });

it("keeps a sweep of 4,096 freshly sealed values hot and evicts the least recently opened one", () => {
  vi.stubEnv("ENCRYPTION_KEY", "cache-test");
  const values = Array.from({ length: 4_096 }, () => encrypt("credential"));
  for (const value of values) decrypt(value);
  expect(scryptSync).toHaveBeenCalledTimes(values.length);
  decrypt(values[0]!);
  encrypt("one more");
  decrypt(values[0]!);
  expect(scryptSync).toHaveBeenCalledTimes(values.length + 1);
  decrypt(values[1]!);
  expect(scryptSync).toHaveBeenCalledTimes(values.length + 2);
});
