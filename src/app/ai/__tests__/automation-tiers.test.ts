import { readdirSync, readFileSync } from "node:fs";
import path from "node:path";
import { describe, expect, it } from "vitest";

import { AUTOMATION_MODES, AUTOMATION_TIERS, DEFAULT_AI_CAPABILITIES, modeCapNotice, modeLockReason, nextCycleMode, permittedModes, resolveEffectiveMode, tierOf, type AiCapabilities } from "@/app/ai/ai-automation-mode";
import { distanceFromBottom } from "@/app/ai/ai-scroll";
import { mergeTranscriptAfterError } from "@/app/ai/hooks/use-ai-chat-stream";
import type { Message } from "@/app/ai/ai-types";
import { en as aiEn, zh as aiZh } from "@/lib/i18n/dictionaries/ai";

const everything: AiCapabilities = {
  ...DEFAULT_AI_CAPABILITIES,
  canAuto: true,
  canFullAuto: true,
  canExecute: true,
  aiMaxAutomationMode: "full_auto",
  aiCommandPolicy: "high_risk",
};

describe("the transcript scrolls in its own viewport", () => {
  it("is never brought into view through the page, which would move the page as well", () => {
    for (const file of readdirSync("src/app/ai", { recursive: true, encoding: "utf8" })) {
      if (!/\.tsx?$/.test(file) || file.includes("__tests__")) continue;
      expect(readFileSync(path.join("src/app/ai", file), "utf8"), file).not.toMatch(/^[^/*]*\.scrollIntoView\s*\(/m);
    }
  });

  it("measures the distance from its bottom", () => {
    expect(distanceFromBottom({ scrollHeight: 1000, scrollTop: 600, clientHeight: 400 })).toBe(0);
    expect(distanceFromBottom({ scrollHeight: 1000, scrollTop: 100, clientHeight: 400 })).toBe(500);
    expect(distanceFromBottom({ scrollHeight: 300, scrollTop: 0, clientHeight: 400 })).toBe(0);
  });
});

describe("Manual, Auto and Full auto, with PLAN_ONLY kept for stored conversations", () => {
  it("offers three tiers and keeps the four server modes", () => {
    expect(AUTOMATION_TIERS).toEqual(["ASSISTED", "AUTO", "FULL_AUTO"]);
    expect(AUTOMATION_MODES).toEqual(["PLAN_ONLY", "ASSISTED", "AUTO", "FULL_AUTO"]);
    expect(tierOf("PLAN_ONLY")).toBe("ASSISTED");
    expect(tierOf("FULL_AUTO")).toBe("FULL_AUTO");
  });

  it("names them crisply in both languages", () => {
    expect([aiZh["aiPage.mode.ASSISTED.label"], aiZh["aiPage.mode.AUTO.label"], aiZh["aiPage.mode.FULL_AUTO.label"]]).toEqual(["手动", "自动", "全自动"]);
    expect([aiEn["aiPage.mode.ASSISTED.label"], aiEn["aiPage.mode.AUTO.label"], aiEn["aiPage.mode.FULL_AUTO.label"]]).toEqual(["Manual", "Auto", "Full auto"]);
    expect(aiZh["aiPage.mode.PLAN_ONLY.label"]).toBe("手动（只读）");
    expect(aiZh["aiPage.mode.ASSISTED.hint"]).toMatch(/由你确认后才执行/);
    expect(aiZh["aiPage.mode.AUTO.hint"]).toMatch(/日常操作自动执行.*高风险操作仍需确认/);
    expect(aiZh["aiPage.mode.FULL_AUTO.hint"]).toMatch(/有效期内.*高风险命令/);
    expect(aiEn["aiPage.mode.FULL_AUTO.hint"]).toMatch(/rm -rf \//);
  });

  it("never locks Manual, even under a legacy plan ceiling, and cycles the permitted tiers", () => {
    const planCeiling = { ...everything, aiMaxAutomationMode: "plan" as const };
    expect(modeLockReason("ASSISTED", planCeiling)).toBeNull();
    expect(modeLockReason("AUTO", planCeiling)).toBe("platform_ceiling");
    expect(permittedModes(planCeiling)).toEqual(["ASSISTED"]);
    expect(permittedModes(everything)).toEqual(["ASSISTED", "AUTO", "FULL_AUTO"]);
    expect(permittedModes(DEFAULT_AI_CAPABILITIES)).toEqual(["ASSISTED"]);
    // A legacy PLAN_ONLY conversation moves on from Manual.
    expect(nextCycleMode("PLAN_ONLY", everything)).toBe("AUTO");
    expect(nextCycleMode("FULL_AUTO", everything)).toBe("ASSISTED");
    expect(nextCycleMode("ASSISTED", DEFAULT_AI_CAPABILITIES)).toBeNull();
  });

  it("still resolves a stored PLAN_ONLY conversation as read-only (the server keeps its rules)", () => {
    const resolved = resolveEffectiveMode({ requested: "PLAN_ONLY", caps: everything, now: 0 });
    expect(resolved).toMatchObject({ requested: "PLAN_ONLY", effective: "PLAN_ONLY", downgraded: false });
    // A plan ceiling still holds a Manual conversation read-only, and says why.
    expect(resolveEffectiveMode({ requested: "ASSISTED", caps: { ...everything, aiMaxAutomationMode: "plan" }, now: 0 }))
      .toMatchObject({ effective: "PLAN_ONLY", downgraded: true, reasons: ["platform_ceiling"] });
  });

  it("explains a capped Auto / Full auto with the reason and nothing for Manual", () => {
    const at = (requested: "ASSISTED" | "AUTO" | "FULL_AUTO", caps: AiCapabilities, expiresAt: string | null = null) => modeCapNotice({
      requested,
      effective: resolveEffectiveMode({ requested, caps, expiresAt, now: Date.parse("2026-12-10T00:00:00Z") }),
      caps,
      hostingEnabled: true,
    });
    expect(at("FULL_AUTO", { ...everything, aiCommandPolicy: "always" }, "2026-12-11T00:00:00Z")).toEqual({ reason: "policy_always", mode: "FULL_AUTO", effective: "FULL_AUTO" });
    expect(at("FULL_AUTO", { ...everything, aiMaxAutomationMode: "auto" }, "2026-12-11T00:00:00Z")).toEqual({ reason: "platform_ceiling", mode: "FULL_AUTO", effective: "AUTO" });
    expect(at("AUTO", { ...everything, canAuto: false, canFullAuto: false })).toEqual({ reason: "missing_permission", mode: "AUTO", effective: "ASSISTED" });
    // An ended window is the header's to say; Manual has nothing to explain.
    expect(at("FULL_AUTO", everything, "2026-12-09T00:00:00Z")).toBeNull();
    expect(at("ASSISTED", { ...everything, aiCommandPolicy: "always" })).toBeNull();
    expect(modeCapNotice({ requested: "AUTO", effective: resolveEffectiveMode({ requested: "AUTO", caps: everything, now: 0 }), caps: { ...everything, aiCommandPolicy: "always" }, hostingEnabled: false })).toBeNull();
    for (const reason of ["policy_always", "platform_ceiling", "missing_permission", "target_policy_ceiling"]) {
      expect(aiZh[`aiPage.modeBanner.${reason}`], reason).toBeTruthy();
      expect(aiEn[`aiPage.modeBanner.${reason}`], reason).toBeTruthy();
    }
  });
});

describe("a reply that ends in an error", () => {
  it("keeps the steps the server saved after a stream error, then the error", () => {
    const message = (id: string, role: Message["role"], content: string): Message => ({
      id, conversationId: "c", role, content, reasoningContent: null, imageUrls: "[]", model: null,
      inputTokens: null, outputTokens: null, latencyMs: null, createdAt: "2026-12-10T00:00:00Z",
    });
    const server = [message("u", "user", "check nginx"), message("a1", "assistant", "Restarting nginx.")];
    const error = message("err", "assistant", "network error");
    expect(mergeTranscriptAfterError(server, message("p", "assistant", "Restarting nginx."), error).map((m) => m.id)).toEqual(["u", "a1", "err"]);
    expect(mergeTranscriptAfterError(server, message("p", "assistant", "Now verifying"), error).map((m) => m.id)).toEqual(["u", "a1", "p", "err"]);
  });
});
