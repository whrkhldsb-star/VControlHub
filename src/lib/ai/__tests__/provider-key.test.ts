import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";

vi.mock("@/lib/db", () => ({ prisma: {}, isUniqueViolation: () => false }));
vi.mock("@/lib/settings/runtime", () => ({
  getAiProviderListLimit: async () => 50,
  getAiConversationListLimit: async () => 50,
}));
vi.mock("@/lib/concurrency/advisory-lock", () => ({ lockForTransaction: async () => undefined }));

import { encrypt } from "@/lib/crypto/service";
import { BusinessError } from "@/lib/errors";
import { t } from "@/lib/i18n/service-translations";
import { safeDecryptApiKey } from "../service-crud";

describe("the provider API key as sent to the provider", () => {
  beforeEach(() => vi.stubEnv("ENCRYPTION_KEY", "provider-key-test-key"));
  afterEach(() => vi.unstubAllEnvs());

  it("is the decrypted key, and nothing for a keyless provider", () => {
    expect(safeDecryptApiKey(encrypt("sk-live"))).toBe("sk-live");
    expect(safeDecryptApiKey("")).toBe("");
  });

  it("is an error when the stored key is not sealed or cannot be decrypted, never the stored text", () => {
    // The stored text used to go out as the API key: a request with a nonsense credential to a third party.
    const sealed = encrypt("sk-live");
    vi.stubEnv("ENCRYPTION_KEY", "another-installation-key");
    for (const stored of ["sk-plain", sealed]) {
      expect(() => safeDecryptApiKey(stored)).toThrow(BusinessError);
      expect(() => safeDecryptApiKey(stored)).toThrow(t("backend.ai.providerKeyUnreadable"));
    }
  });
});
