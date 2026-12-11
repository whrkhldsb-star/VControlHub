import { describe, expect, it } from "vitest";
import { en as aiEn, zh as aiZh } from "@/lib/i18n/dictionaries/ai";
import { en as apiEn, zh as apiZh } from "@/lib/i18n/dictionaries/ai-chat-api";

/* ── i18n ──────────────────────────────────────────────────────────── */

describe("every new sentence exists in both languages", () => {
  it("has the same keys in Chinese and English", () => {
    expect(Object.keys(aiZh).sort()).toEqual(Object.keys(aiEn).sort());
    expect(Object.keys(apiZh).sort()).toEqual(Object.keys(apiEn).sort());
    for (const key of [
      "aiPage.header.more", "aiPage.settingsClose", "aiPage.jumpToLatest", "aiPage.pendingApprovals.expand", "aiPage.pendingApprovals.collapse",
      "aiPage.pins.quickPin", "aiPage.quickStart.start", "aiPage.mode.legacyPlanBadge", "aiPage.mode.infoToggle",
      "aiPage.duration.days", "aiPage.duration.countdownDays", "aiPage.fullAuto.extendTitle", "aiPage.fullAuto.secretNote",
    ]) {
      expect(aiZh[key], key).toBeTruthy();
      expect(aiEn[key], key).toBeTruthy();
    }
    expect(aiZh["aiPage.fullAuto.ttlOption"]).toBeUndefined();
  });
});
