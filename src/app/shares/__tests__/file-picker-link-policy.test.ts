import { describe, expect, it } from "vitest";
import { SHARE_BATCH_MAX } from "@/lib/share-link/policy";
import { shareBatches, type SelectedEntry } from "../share-picker-batches";
import {
  DEFAULT_SHARE_POLICY, SHARE_PICKER_DEFAULT_EXPIRY_HOURS, sharePolicyPayload,
} from "@/components/storage/share-policy-fields";

describe("links made in the Shares file picker carry an expiry, and can carry a password and a limit", () => {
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

  it("keeps selections in order at batch boundaries and indexes each folder individually", () => {
    const files = Array.from({ length: SHARE_BATCH_MAX + 2 }, (_, n): SelectedEntry => ({
      key: String(n), id: String(n), name: String(n), path: String(n), storageNodeId: "node", entryType: "FILE",
    }));
    const folder: SelectedEntry = { key: "d", name: "d", path: "d", storageNodeId: "node", entryType: "DIRECTORY" };
    const selected = [...files, folder, ...files.slice(0, 2)];
    const groups = [...shareBatches(selected)];
    expect(groups.map(group => group.length)).toEqual([SHARE_BATCH_MAX, 2, 1, 2]);
    expect(groups.flat()).toEqual(selected);
  });
});
