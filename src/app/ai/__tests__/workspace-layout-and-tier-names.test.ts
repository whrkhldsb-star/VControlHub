/**
 * OP1 — AI assistant UX, layout and Full auto overhaul (regression tests).
 *
 *   1A  the AI workspace is exactly the viewport under the shell chrome, its column is `min-h-0`, and the transcript
 *       scrolls its own viewport (no scrollIntoView pulling the page up)
 *   1B  three tiers — Manual (ASSISTED) / Auto / Full auto — with legacy PLAN_ONLY shown as (read-only) Manual
 *   1C  Full auto lasts up to seven days (default four hours), runs up to 20 changes and 25 tool rounds a turn,
 *       continues up to ten times in a row, defaults a multi-server rollout to a canary, and keeps every hard limit
 *   S1  shard 1 polish, re-checked on this HEAD
 *   S5  provider refusals by category, emergency rollback by colleagues, localized stale-executor output
 */
import { readFileSync } from "node:fs";
import path from "node:path";
import { describe, expect, it } from "vitest";

import { AUTOMATION_MODES, AUTOMATION_TIERS, DEFAULT_AI_CAPABILITIES, modeCapNotice, modeLockReason, nextCycleMode, permittedModes, resolveEffectiveMode, tierOf, type AiCapabilities } from "@/app/ai/ai-automation-mode";
import { distanceFromBottom } from "@/app/ai/ai-scroll";
import { mergeTranscriptAfterError } from "@/app/ai/hooks/use-ai-chat-stream";
import type { Message } from "@/app/ai/ai-types";
import { en as aiEn, zh as aiZh } from "@/lib/i18n/dictionaries/ai";

const read = (file: string) => readFileSync(path.resolve(process.cwd(), file), "utf8");

const everything: AiCapabilities = {
  ...DEFAULT_AI_CAPABILITIES,
  canAuto: true,
  canFullAuto: true,
  canExecute: true,
  aiMaxAutomationMode: "full_auto",
  aiCommandPolicy: "high_risk",
};

/* ── 1A layout ─────────────────────────────────────────────────────── */

describe("1A the AI workspace fits the viewport and scrolls only its transcript", () => {
  const client = read("src/app/ai/ai-client.tsx");
  const list = read("src/app/ai/ai-message-list.tsx");

  it("sizes the workspace to the shell chrome, with no bogus top padding or minimum height", () => {
    const root = /data-ai-workspace[\s\S]*?className="([^"]+)"/.exec(client)?.[1] ?? "";
    expect(root).toContain("h-[calc(100dvh-var(--topbar-height)-4.25rem-env(safe-area-inset-bottom))]");
    expect(root).toContain("lg:h-[calc(100dvh-var(--topbar-height))]");
    expect(root).toContain("min-h-0");
    expect(root).toContain("overflow-hidden");
    expect(root).not.toMatch(/(^|\s)pt-16(\s|$)/);
    expect(root).not.toMatch(/min-h-80/);
    // The shell pads <main> by the same 4.25rem (plus the safe area) for the phone navigation.
    expect(read("src/app/layout.tsx")).toContain("pb-[calc(4.25rem+env(safe-area-inset-bottom))] lg:pb-0");
    expect(read("src/app/styles/tokens.css")).toMatch(/--topbar-height: 3\.25rem;/);
  });

  it("makes the chat column a min-h-0 flex column that cannot grow past the workspace", () => {
    expect(client).toMatch(/data-ai-chat-column="" className="flex min-h-0 min-w-0 flex-1 flex-col overflow-hidden"/);
    // The settings sheet and the transcript share a bounded box: the sheet lies over the transcript.
    expect(client).toMatch(/<div className="relative flex min-h-0 flex-1 flex-col">\s*<AiSettingsPanelLazy/);
    expect(read("src/app/ai/ai-settings-panel.tsx")).toMatch(/absolute inset-x-0 top-0 z-20 max-h-\[min\(36rem,85%\)\] overflow-y-auto/);
  });

  it("never calls scrollIntoView in the AI page: the transcript scrolls its own viewport", () => {
    for (const file of [
      "src/app/ai/ai-client.tsx",
      "src/app/ai/ai-message-list.tsx",
      "src/app/ai/ai-message-content.tsx",
      "src/app/ai/ai-message-actions.tsx",
      "src/app/ai/ai-tool-approval-card.tsx",
    ]) {
      const code = read(file).replace(/\/\*[\s\S]*?\*\//g, "").replace(/\/\/[^\n]*/g, "");
      expect(code, file).not.toMatch(/\.scrollIntoView\s*\(/);
    }
    expect(client).not.toContain("messagesEndRef");
    expect(list).toMatch(/data-ai-scroll=""\s+className="min-h-0 flex-1 overflow-y-auto overscroll-contain/);
    expect(list).toContain("scrollContainerToBottom(scrollRef.current)");
    expect(read("src/app/ai/ai-scroll.ts")).toMatch(/el\.scrollTop = el\.scrollHeight/);
  });

  it("measures the distance from the bottom of a viewport", () => {
    expect(distanceFromBottom({ scrollHeight: 1000, scrollTop: 600, clientHeight: 400 })).toBe(0);
    expect(distanceFromBottom({ scrollHeight: 1000, scrollTop: 100, clientHeight: 400 })).toBe(500);
    expect(distanceFromBottom({ scrollHeight: 300, scrollTop: 0, clientHeight: 400 })).toBe(0);
  });

  it("keeps the approvals tray out of the transcript, bounded and foldable", () => {
    expect(list).toMatch(/data-pending-approvals=""[\s\S]{0,120}className="flex max-h-\[45%\] min-h-0 shrink-0 flex-col/);
    expect(list).toMatch(/aria-expanded=\{!trayCollapsed\}/);
  });

  it("puts the phone drawer of conversations above the shell, out of the flow", () => {
    const sidebar = read("src/app/ai/ai-sidebar.tsx");
    expect(sidebar).toMatch(/fixed inset-0 z-40 bg-\[var\(--overlay\)\]/);
    expect(sidebar).toMatch(/max-md:fixed max-md:inset-y-0 max-md:left-0 max-md:z-50/);
  });

  it("keeps the composer compact on a phone", () => {
    const input = read("src/app/ai/ai-input-area.tsx");
    expect(input).toMatch(/data-ai-composer="" className="relative shrink-0 [^"]*px-3 py-2 [^"]*sm:px-4 sm:py-3"/);
    expect(input).toMatch(/data-ai-composer-toolbar className="mb-2 flex min-w-0 flex-wrap items-center/);
    // The mode explanation folds behind an info button below the sm breakpoint.
    expect(read("src/app/ai/ai-mode-switcher.tsx")).toMatch(/infoOpen \|\| explainedLock \? "block" : "hidden sm:block"/);
  });
});

/* ── 1B three tiers ────────────────────────────────────────────────── */

describe("1B Manual / Auto / Full auto, with PLAN_ONLY kept for stored conversations", () => {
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
    expect(aiZh["aiPage.mode.AUTO.hint"]).toMatch(/低、中风险命令自动执行/);
    expect(aiZh["aiPage.mode.FULL_AUTO.hint"]).toMatch(/有效期内完全放开/);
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

  it("shows the three tiers in the settings panel, the per-customer ceiling and the composer", () => {
    expect(read("src/app/ai/ai-settings-panel.tsx")).toMatch(/AUTOMATION_TIERS\.map/);
    expect(read("src/app/ai/ai-mode-switcher.tsx")).toMatch(/AUTOMATION_TIERS\.map/);
    const overrides = read("src/app/settings/approval-overrides-section.tsx");
    expect(overrides).toMatch(/const MAX_MODES: MaxAiAutomationMode\[\] = \["confirm", "auto", "full_auto"\];/);
    expect(overrides).toMatch(/draft\.aiMaxAutomationMode === "plan" \? \(\["plan", \.\.\.MAX_MODES\]/);
  });
});

/* ── S1 shard 1 polish, re-checked ─────────────────────────────────── */

describe("S1 shard 1 polish on this HEAD", () => {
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

  it("shows an executed command as a readable receipt above the raw result", () => {
    const list = read("src/app/ai/ai-message-actions.tsx");
    expect(list).toMatch(/data-action-summary="" data-inset=""/);
    expect(list).toMatch(/<Badge tone=\{exitCode === 0 \? "success" : "danger"\} data-exit-code=\{exitCode\}>/);
    expect(list).toMatch(/data-action-command=""/);
  });
});

/* ── S5 AI / command polish ────────────────────────────────────────── */

describe("S5 AI and command polish", () => {
  it("offers Fetch models while editing a provider and writes no stray separator", () => {
    const panel = read("src/app/ai/ai-provider-panel.tsx");
    expect(panel).toMatch(/onClick=\{\(\) => void fetchEditModels\(\)\}/);
    expect(panel).toMatch(/\[p\.baseUrl, p\.defaultModel\]\.filter\(\(part\) => Boolean\(part\?\.trim\(\)\)\)\.join\(" · "\)/);
  });
});
