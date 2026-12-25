import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";

import { StoredSecretError, encrypt } from "@/lib/crypto/service";
import { t } from "@/lib/i18n/service-translations";
import { openTwoFactorSecret, sealTwoFactorSecret } from "@/lib/auth/two-factor-secret";

describe("two-factor-secret seal/open", () => {
  beforeEach(() => vi.stubEnv("ENCRYPTION_KEY", "two-factor-seed-test-key"));
  afterEach(() => vi.unstubAllEnvs());

  it("seals a seed and opens it again", () => {
    const sealed = sealTwoFactorSecret("JBSWY3DPEHPK3PXP");
    expect(sealed).not.toContain("JBSWY3DPEHPK3PXP");
    expect(openTwoFactorSecret(sealed)).toBe("JBSWY3DPEHPK3PXP");
  });

  it("refuses a plaintext seed instead of verifying codes against it", () => {
    expect(() => openTwoFactorSecret("LEGACYPLAIN")).toThrow(StoredSecretError);
    expect(() => openTwoFactorSecret("LEGACYPLAIN")).toThrow(t("backend.auth.twoFactorSeedUnreadable"));
  });

  it("refuses a seed sealed under another installation's key", () => {
    const sealed = encrypt("JBSWY3DPEHPK3PXP");
    vi.stubEnv("ENCRYPTION_KEY", "another-installation-key");
    let refused: unknown;
    try { openTwoFactorSecret(sealed); } catch (error) { refused = error; }
    expect(refused).toBeInstanceOf(StoredSecretError);
    expect(refused).toMatchObject({ problem: "unreadable" });
  });
});
