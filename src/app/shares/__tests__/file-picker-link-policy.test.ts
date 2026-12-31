import { readFileSync } from "node:fs";
import path from "node:path";
import { beforeEach, describe, expect, it, vi } from "vitest";
const tree = vi.hoisted(() => ({
  /** Folder -> names of its sub-folders, as the storage itself has them. */
  folders: new Map<string, string[]>(),
  synced: [] as string[],
  failing: new Set<string>(),
  csrf: vi.fn(),
}));
import {
  DEFAULT_SHARE_POLICY, SHARE_PICKER_DEFAULT_EXPIRY_HOURS, sharePolicyPayload,
} from "@/components/storage/share-policy-fields";

const source = (relative: string) => readFileSync(path.join(process.cwd(), relative), "utf8");

beforeEach(() => {
  vi.clearAllMocks();
  tree.folders.clear();
  tree.synced.length = 0;
  tree.failing.clear();
});

describe("S3-P1-5 links made in the Shares file picker carry an expiry, and can carry a password and a limit", () => {
  it("defaults to 24 hours instead of a link that never expires", () => {
    expect(SHARE_PICKER_DEFAULT_EXPIRY_HOURS).toBe(24);
    expect(sharePolicyPayload(DEFAULT_SHARE_POLICY)).toEqual({ ok: true, payload: { expiresInHours: 24 } });
  });

  it("never expires only when that is what was chosen", () => {
    expect(sharePolicyPayload({ ...DEFAULT_SHARE_POLICY, expiry: "never" })).toEqual({ ok: true, payload: {} });
    expect(sharePolicyPayload({ ...DEFAULT_SHARE_POLICY, expiry: "168" })).toEqual({ ok: true, payload: { expiresInHours: 168 } });
    expect(sharePolicyPayload({ ...DEFAULT_SHARE_POLICY, expiry: "custom", customHours: "36" })).toEqual({ ok: true, payload: { expiresInHours: 36 } });
  });

  it("sends the password and the download limit when they are set", () => {
    expect(sharePolicyPayload({ expiry: "24", customHours: "", password: "s3cret", maxDownloads: "5" }))
      .toEqual({ ok: true, payload: { expiresInHours: 24, password: "s3cret", maxDownloads: 5 } });
  });

  it("refuses what the API would refuse, before any link is created", () => {
    expect(sharePolicyPayload({ ...DEFAULT_SHARE_POLICY, expiry: "custom", customHours: "" })).toMatchObject({ ok: false, errorKey: "sharesPage.picker.customHoursInvalid" });
    expect(sharePolicyPayload({ ...DEFAULT_SHARE_POLICY, expiry: "custom", customHours: "0" })).toMatchObject({ ok: false });
    expect(sharePolicyPayload({ ...DEFAULT_SHARE_POLICY, expiry: "custom", customHours: String(24 * 3650 + 1) })).toMatchObject({ ok: false });
    expect(sharePolicyPayload({ ...DEFAULT_SHARE_POLICY, password: "   " })).toMatchObject({ ok: false, errorKey: "sharesPage.picker.passwordBlank" });
    expect(sharePolicyPayload({ ...DEFAULT_SHARE_POLICY, maxDownloads: "1.5" })).toMatchObject({ ok: false, errorKey: "sharesPage.picker.maxDownloadsInvalid" });
  });

  it("the picker sends the policy with every link it creates", () => {
    const picker = source("src/app/shares/share-file-picker.tsx");
    expect(picker).toContain("sharePolicyPayload(policy)");
    expect(picker).toContain("...linkPolicy,");
    expect(picker).toContain("<SharePolicyFields");
  });
});
