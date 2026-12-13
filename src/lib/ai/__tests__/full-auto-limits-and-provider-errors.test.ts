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
import { describe, expect, it, vi } from "vitest";

const db = vi.hoisted(() => {
  const model = () => ({
    findFirst: vi.fn(), findMany: vi.fn(), findUnique: vi.fn(), count: vi.fn(), deleteMany: vi.fn(),
    updateMany: vi.fn(), update: vi.fn(), create: vi.fn(), createMany: vi.fn(), upsert: vi.fn(),
  });
  return {
    $transaction: vi.fn(), $queryRaw: vi.fn(), $executeRaw: vi.fn(),
    aiConversation: model(), aiHostedAction: model(), aiMessage: model(), aiProvider: model(), server: model(),
    knowledgeBase: model(), knowledgeDocument: model(), knowledgeChunk: model(), setting: model(),
    approvalPolicyOverride: model(), team: model(),
  };
});

vi.mock("@/lib/db", () => ({ prisma: db, isUniqueViolation: () => false }));
vi.mock("@/lib/ai/hosted-transport", () => ({ runHostedServerCommand: vi.fn() }));
vi.mock("@/lib/command/service", () => ({ createCommandRequest: vi.fn(), cancelCommandRequest: vi.fn() }));
vi.mock("@/lib/auth/audit-log", () => ({ auditUserAction: vi.fn(), auditSystemAction: vi.fn() }));
vi.mock("@/lib/playbook/service", () => ({ assertPlaybookCommandStepsInScope: vi.fn(), runPlaybook: vi.fn(), reconcileTerminalPlaybookJobs: vi.fn() }));
vi.mock("@/lib/scheduled-task/service", () => ({ listScheduledTasks: vi.fn(), createScheduledTask: vi.fn(), computeNextRun: vi.fn() }));

import { DEFAULT_AI_CAPABILITIES, defaultFullAutoTtl, formatCountdown, formatTtlDuration, FULL_AUTO_TTL_CHOICES, fullAutoTtlOptions } from "@/app/ai/ai-automation-mode";
import { maxConsecutiveAutoContinues, MAX_CONSECUTIVE_AUTO_CONTINUES, MAX_CONSECUTIVE_AUTO_CONTINUES_FULL_AUTO } from "@/app/ai/hooks/use-ai-continuation";
import { buildModeSystemPrompt, providerHttpErrorMessage } from "@/lib/ai/chat-orchestrator";
import {
  decideAiAutoExecution,
  DEFAULT_FULL_AUTO_TTL_MINUTES,
  MAX_FULL_AUTO_TTL_MINUTES,
  MAX_MUTATING_STEPS_ANY_MODE,
  MAX_MUTATING_STEPS_FULL_AUTO,
  MAX_MUTATING_STEPS_PER_TURN,
  maxMutatingStepsForMode,
  maxToolRoundsForMode,
} from "@/lib/ai/execution-mode";
import * as limits from "@/lib/ai/execution-mode-limits";
import { normalizeHostedRollout } from "@/lib/ai/hosted-helpers";
import { mayRollbackOthersConfigChange } from "@/lib/ai/hosted-config-rollback";
import { AiProviderHttpError, providerRequestReason } from "@/lib/ai/provider-errors";
import { createConversationSchema, FULL_AUTO_TTL_MAX_MINUTES, updateConversationSchema } from "@/lib/ai/schema";
import { countTurnAutomaticMutations } from "@/lib/ai/turn-budget";
import { DEFAULT_APPROVAL_POLICIES, type ApprovalPolicySnapshot } from "@/lib/settings/command-policy";
import { en as aiEn, zh as aiZh } from "@/lib/i18n/dictionaries/ai";
import { en as apiEn, zh as apiZh } from "@/lib/i18n/dictionaries/ai-chat-api";
import { interpolate } from "@/lib/i18n/core";

const read = (file: string) => readFileSync(path.resolve(process.cwd(), file), "utf8");
const zhT = (key: string, vars?: Record<string, string | number>) => interpolate(aiZh[key] ?? key, vars);
const enT = (key: string, vars?: Record<string, string | number>) => interpolate(aiEn[key] ?? key, vars);

const lenient: ApprovalPolicySnapshot = { ...DEFAULT_APPROVAL_POLICIES, aiCommandApprovalPolicy: "high_risk", aiMaxAutomationMode: "full_auto", aiFullAutoAllowCritical: true };

const decide = (overrides: Partial<Parameters<typeof decideAiAutoExecution>[0]> = {}) => decideAiAutoExecution({
  effectiveMode: "FULL_AUTO",
  actionType: "execute_command",
  effectiveRisk: "high",
  denylisted: false,
  policies: lenient,
  submitterMayExecute: true,
  targetServerId: "srv-1",
  pinnedServerIds: [],
  hasSelectedCustomer: true,
  mutatingStepsThisTurn: 0,
  ...overrides,
});

/* ── 1C Full auto that can finish the job ──────────────────────────── */

describe("1C Full auto lasts long enough and does enough to finish a job, inside every hard limit", () => {
  it("bounds grants by the configured ceiling while keeping the seven-day request limit and four-hour default", () => {
    expect(MAX_FULL_AUTO_TTL_MINUTES).toBe(10_080);
    expect(DEFAULT_FULL_AUTO_TTL_MINUTES).toBe(240);
    expect(FULL_AUTO_TTL_MAX_MINUTES).toBe(MAX_FULL_AUTO_TTL_MINUTES);
    const base = { providerId: "p", model: "m", automationMode: "FULL_AUTO" as const };
    expect(createConversationSchema.safeParse({ ...base, automationModeTtlMinutes: 10_080 }).success).toBe(true);
    expect(createConversationSchema.safeParse({ ...base, automationModeTtlMinutes: 10_081 }).success).toBe(false);
    expect(createConversationSchema.safeParse({ ...base, automationModeTtlMinutes: 4 }).success).toBe(false);
    expect(updateConversationSchema.safeParse({ automationMode: "FULL_AUTO", automationModeTtlMinutes: 1_440 }).success).toBe(true);
    expect(updateConversationSchema.safeParse({ automationMode: "FULL_AUTO", automationModeTtlMinutes: 10_081 }).success).toBe(false);
    expect(updateConversationSchema.safeParse({ automationMode: "PLAN_ONLY" }).success).toBe(true);
    expect(limits.clampFullAutoTtlMinutes(10_080, 60)).toBe(60);
    expect(limits.clampFullAutoTtlMinutes(undefined, 60)).toBe(60);
    expect(limits.clampFullAutoTtlMinutes(undefined, 10_080)).toBe(240);
    expect(limits.clampFullAutoTtlMinutes(20_000, 20_000)).toBe(10_080);
  });

  it("offers practical windows from half an hour to a week, and preselects the default", () => {
    expect(FULL_AUTO_TTL_CHOICES).toEqual([30, 120, 240, 480, 1_440, 10_080]);
    expect(fullAutoTtlOptions(10_080)).toEqual([30, 120, 240, 480, 1_440, 10_080]);
    expect(fullAutoTtlOptions(1_440)).toEqual([30, 120, 240, 480, 1_440]);
    expect(fullAutoTtlOptions(60)).toEqual([30]);
    expect(fullAutoTtlOptions(10)).toEqual([10]);
    expect(defaultFullAutoTtl({ maxFullAutoTtlMinutes: 10_080, defaultFullAutoTtlMinutes: 240 })).toBe(240);
    // A default that is not offered: the longest window that does not exceed it.
    expect(defaultFullAutoTtl({ maxFullAutoTtlMinutes: 10_080, defaultFullAutoTtlMinutes: 300 })).toBe(240);
    expect(defaultFullAutoTtl({ maxFullAutoTtlMinutes: 60, defaultFullAutoTtlMinutes: 240 })).toBe(30);
    expect(DEFAULT_AI_CAPABILITIES).toMatchObject({ maxFullAutoTtlMinutes: 240, defaultFullAutoTtlMinutes: 240 });
  });

  it("names a window in hours and days, never 10080 minutes", () => {
    expect([30, 120, 240, 480, 1_440, 10_080].map((minutes) => formatTtlDuration(minutes, zhT))).toEqual(["30 分钟", "2 小时", "4 小时", "8 小时", "1 天", "7 天"]);
    expect([30, 120, 1_440, 10_080].map((minutes) => formatTtlDuration(minutes, enT))).toEqual(["30 minutes", "2 hours", "1 day", "7 days"]);
    expect(formatTtlDuration(1, enT)).toBe("1 minute");
    expect(formatTtlDuration(90, enT)).toBe("1 hour 30 minutes");
    expect(formatTtlDuration(1_500, zhT)).toBe("1 天 1 小时");
    expect(zhT("aiPage.fullAuto.confirm", { duration: formatTtlDuration(10_080, zhT) })).toBe("开启 7 天");
  });

  it("counts down in days and hours, then h:mm:ss, then mm:ss", () => {
    const minute = 60_000;
    const hour = 60 * minute;
    const day = 24 * hour;
    expect(formatCountdown(6 * day + 23 * hour + 5 * minute, zhT)).toBe("6 天 23 小时");
    expect(formatCountdown(6 * day + 23 * hour + 5 * minute, enT)).toBe("6d 23h");
    expect(formatCountdown(day, enT)).toBe("1d 0h");
    expect(formatCountdown(3 * hour + 45 * minute + 12_000)).toBe("3:45:12");
    expect(formatCountdown(29 * minute + 45_000)).toBe("29:45");
    expect(formatCountdown(-5)).toBe("00:00");
    // Without a translator (a caller that only wants the clock) the compact form is used.
    expect(formatCountdown(2 * day)).toBe("2d 0h");
  });

  it("runs up to 20 changes a turn in Full auto and 6 in Auto, and fails closed on an unknown spend", async () => {
    expect([maxMutatingStepsForMode("FULL_AUTO"), maxMutatingStepsForMode("AUTO"), maxMutatingStepsForMode("ASSISTED"), maxMutatingStepsForMode("PLAN_ONLY")]).toEqual([20, 6, 0, 0]);
    expect(MAX_MUTATING_STEPS_PER_TURN).toBe(6);
    expect(MAX_MUTATING_STEPS_FULL_AUTO).toBe(20);
    expect(decide({ mutatingStepsThisTurn: 19 })).toEqual({ autoRun: true, decisionSource: "AI_MODE_FULL_AUTO" });
    expect(decide({ mutatingStepsThisTurn: 20 })).toEqual({ autoRun: false, reason: "turn_mutation_cap_reached" });
    expect(decide({ effectiveMode: "AUTO", effectiveRisk: "medium", mutatingStepsThisTurn: 5 })).toEqual({ autoRun: true, decisionSource: "AI_MODE_AUTO" });
    expect(decide({ effectiveMode: "AUTO", effectiveRisk: "medium", mutatingStepsThisTurn: 6 })).toEqual({ autoRun: false, reason: "turn_mutation_cap_reached" });
    // A Full auto turn capped to Auto by its target's policy spends Auto's budget.
    expect(decide({ effectiveRisk: "medium", mutatingStepsThisTurn: 6, policies: { ...lenient, aiMaxAutomationMode: "auto" } }))
      .toEqual({ autoRun: false, reason: "turn_mutation_cap_reached" });
    // Unknown counts as exhausted in every mode.
    expect(MAX_MUTATING_STEPS_ANY_MODE).toBeGreaterThanOrEqual(MAX_MUTATING_STEPS_FULL_AUTO);
    expect(await countTurnAutomaticMutations({}, "conv-1", "u-1")).toBe(MAX_MUTATING_STEPS_ANY_MODE);
    expect(decide({ mutatingStepsThisTurn: MAX_MUTATING_STEPS_ANY_MODE })).toEqual({ autoRun: false, reason: "turn_mutation_cap_reached" });
  });

  it("gives Full auto 25 tool rounds an answer, Auto 10 and Manual 6", () => {
    expect([maxToolRoundsForMode("FULL_AUTO"), maxToolRoundsForMode("AUTO"), maxToolRoundsForMode("ASSISTED"), maxToolRoundsForMode("PLAN_ONLY")]).toEqual([25, 10, 6, 6]);
    // The browser reads the same numbers from the module without the server's imports.
    expect(limits.maxToolRoundsForMode("FULL_AUTO")).toBe(25);
    expect(limits.MAX_FULL_AUTO_TTL_MINUTES).toBe(MAX_FULL_AUTO_TTL_MINUTES);
    expect(read("src/lib/ai/execution-mode-limits.ts")).not.toMatch(/@\/lib\/auth|risk-classifier/);
  });

  it("continues by itself up to ten times in a row in Full auto, three otherwise", () => {
    expect(MAX_CONSECUTIVE_AUTO_CONTINUES).toBe(3);
    expect(MAX_CONSECUTIVE_AUTO_CONTINUES_FULL_AUTO).toBe(10);
    expect(maxConsecutiveAutoContinues("FULL_AUTO")).toBe(10);
    expect(maxConsecutiveAutoContinues("AUTO")).toBe(3);
    expect(maxConsecutiveAutoContinues(null)).toBe(3);
    expect(read("src/app/ai/ai-client.tsx")).toMatch(/mode: automation\.hostingEnabled \? automation\.effective\.effective : null/);
  });

  it("defaults a multi-server run to a canary that stops on failure when the model leaves the flags out", () => {
    expect(normalizeHostedRollout({}, 3)).toMatchObject({ canaryFirst: true, stopOnFailure: true });
    const multi = { targetServerId: "srv-1", targetServerIds: ["srv-1", "srv-2", "srv-3"], hasSelectedCustomer: true };
    expect(decide({ ...multi, rollout: normalizeHostedRollout({}, 3) })).toEqual({ autoRun: true, decisionSource: "AI_MODE_FULL_AUTO" });
    // No rollout handed over at all: the same staged default, not a bounce.
    expect(decide(multi)).toEqual({ autoRun: true, decisionSource: "AI_MODE_FULL_AUTO" });
    expect(decide({ ...multi, effectiveMode: "AUTO", effectiveRisk: "low" })).toEqual({ autoRun: true, decisionSource: "AI_MODE_AUTO" });
    // An explicit opt-out still pauses.
    expect(decide({ ...multi, rollout: { canaryFirst: false, stopOnFailure: true } })).toEqual({ autoRun: false, reason: "full_auto_multi_target_requires_canary" });
    // Both deciders hand the staged rollout over for every multi-target action.
    for (const file of ["src/lib/ai/chat-tool-approval.ts", "src/lib/ai/hosted-auto-execution.ts"]) {
      expect(read(file), file).toMatch(/Array\.isArray\(params\.serverIds\) \|\| targetIds\.length > 1 \? \{ rollout: normalizeHostedRollout\(params, targetIds\.length\) \}/);
    }
  });

  it("keeps every hard limit in Full auto: denylist, policy always, execute permission, ceilings, protected files, lasting automation", () => {
    expect(decide({ denylisted: true, effectiveRisk: "critical" })).toEqual({ autoRun: false, reason: "denylisted_command" });
    expect(decide({ policies: { ...lenient, aiCommandApprovalPolicy: "always" } })).toEqual({ autoRun: false, reason: "policy_always" });
    expect(decide({ submitterMayExecute: false })).toEqual({ autoRun: false, reason: "no_execute_permission" });
    expect(decide({ policies: { ...lenient, aiMaxAutomationMode: "confirm" } })).toEqual({ autoRun: false, reason: "target_policy_ceiling" });
    expect(decide({ actionType: "modify_config", requiresExplicitAck: true })).toEqual({ autoRun: false, reason: "explicit_ack_required" });
    for (const actionType of ["create_automation_task", "manage_cron", "run_playbook"] as const) {
      expect(decide({ actionType })).toEqual({ autoRun: false, reason: "lasting_automation_always_confirms" });
    }
    expect(decide({ effectiveRisk: "critical", policies: { ...lenient, aiFullAutoAllowCritical: false } })).toEqual({ autoRun: false, reason: "critical_requires_confirm" });
    // A standard config edit (patch_config / modify_config) runs in Full auto.
    expect(decide({ actionType: "modify_config", requiresExplicitAck: false })).toEqual({ autoRun: true, decisionSource: "AI_MODE_FULL_AUTO" });
    expect(decide({ actionType: "restart_service" })).toEqual({ autoRun: true, decisionSource: "AI_MODE_FULL_AUTO" });
    expect(decide({ actionType: "deploy_docker" })).toEqual({ autoRun: true, decisionSource: "AI_MODE_FULL_AUTO" });
  });

  it("tells the model to work as an autonomous SRE in Full auto, with its real budgets", () => {
    const at = { now: new Date("2026-12-10T06:00:00Z"), timeZone: "UTC" };
    const full = buildModeSystemPrompt("FULL_AUTO", [], at);
    expect(full).toMatch(/act as an autonomous SRE/);
    expect(full).toMatch(/call list_servers when no server is pinned or named/);
    expect(full).toMatch(/patch_config for a targeted edit of a standard config/);
    expect(full).toMatch(/then verify it/);
    expect(full).toContain("this turn has already run 20 changes automatically");
    expect(full).toContain("at most 25 tool rounds");
    const auto = buildModeSystemPrompt("AUTO", [], at);
    expect(auto).toContain("this turn has already run 6 changes automatically");
    expect(auto).toContain("at most 10 tool rounds");
    expect(auto).not.toMatch(/autonomous SRE/);
    expect(buildModeSystemPrompt("ASSISTED", [], at)).toContain("at most 6 tool rounds");
  });

  it("says in the dialog and on the card what a turn may do", () => {
    expect(zhT("aiPage.fullAuto.budgetNote", { steps: 20, rounds: 25, continues: 10 })).toBe("每轮最多自动执行 20 项变更，一次回答最多 25 轮工具调用；结果出来后会自动继续，最多连续 10 次。");
    expect(enT("aiPage.fullAuto.budgetNote", { steps: 20, rounds: 25, continues: 10 })).toContain("up to 20 changes by itself");
    expect(aiZh["aiPage.autoDecline.turn_mutation_cap_reached"]).toContain("全自动 20 项");
    expect(aiEn["aiPage.autoDecline.turn_mutation_cap_reached"]).toContain("20 in Full auto");
  });
});

/* ── S1 shard 1 polish, re-checked ─────────────────────────────────── */

describe("S1 shard 1 polish on this HEAD", () => {
  it("drops optional null arguments before a tool call is validated", () => {
    expect(read("src/lib/ai/hosted-proposals.ts")).toMatch(/Object\.entries\(input\.args\)\.filter\(\(\[key, value\]\) => value !== null \|\| required\.includes\(key\)\)/);
  });
});

/* ── S5 AI / command polish ────────────────────────────────────────── */

describe("S5 AI and command polish", () => {
  it("tells an unknown model, an oversized conversation and a rejected key apart, in both languages", () => {
    const notFound = new AiProviderHttpError("x", 404, JSON.stringify({ error: { message: "The model `gpt-9` does not exist or you do not have access to it.", code: "model_not_found" } }), null);
    expect(notFound).toMatchObject({ failureKind: "request", requestReason: "model_not_found" });
    expect(providerHttpErrorMessage(notFound, "zh")).toMatch(/^AI 服务商找不到这个模型，或当前 API Key 无权使用它（404）：.*服务商返回：The model `gpt-9`/);
    expect(providerHttpErrorMessage(notFound, "en")).toMatch(/^The AI provider does not know this model, or this API key may not use it \(404\)/);

    const tooLong = new AiProviderHttpError("x", 400, JSON.stringify({ error: { message: "This model's maximum context length is 8192 tokens. However, your messages resulted in 9100 tokens." } }), null);
    expect(tooLong.requestReason).toBe("context_length");
    expect(providerHttpErrorMessage(tooLong, "zh")).toMatch(/^对话内容超出了模型的上下文长度（400）/);
    expect(new AiProviderHttpError("x", 413, "", null).requestReason).toBe("context_length");

    const badKey = new AiProviderHttpError("x", 401, JSON.stringify({ error: { message: "Incorrect API key provided: sk-abc", code: "invalid_api_key" } }), null);
    expect(badKey).toMatchObject({ failureKind: "access", requestReason: "invalid_key", detail: null });
    expect(providerHttpErrorMessage(badKey, "en")).toBe("The AI provider does not accept this API key (401): update the key in provider management");

    // Anything else keeps its kind, and access / rate-limit diagnostics never reach the page.
    const other = new AiProviderHttpError("x", 400, JSON.stringify({ error: { message: "temperature must be at most 2" } }), null);
    expect(other.requestReason).toBeNull();
    expect(providerHttpErrorMessage(other, "en")).toMatch(/^The AI provider did not accept the request \(400\).*The provider said: temperature must be at most 2$/);
    expect(providerRequestReason("rate_limit", 429, "maximum context length")).toBeNull();
    expect(providerRequestReason("access", 403, "internal diagnostic")).toBeNull();
    for (const key of ["model_not_found", "context_length", "invalid_key"]) {
      expect(apiZh[`apiAiChat.providerError.${key}`], key).toContain("{status}");
      expect(apiEn[`apiAiChat.providerError.${key}`], key).toContain("{status}");
    }
  });

  it("lets a colleague who may run commands and manage servers roll back an AI config change in an emergency", () => {
    const base = { userId: "u2", roles: [] as never[], currentTeamId: "team-1" };
    expect(mayRollbackOthersConfigChange({ ...base, permissions: ["server:write", "command:execute"] })).toBe(true);
    expect(mayRollbackOthersConfigChange({ ...base, permissions: ["server:write", "command:approve"] })).toBe(true);
    // Without the right to manage servers, or with neither execute nor review rights: only one's own.
    expect(mayRollbackOthersConfigChange({ ...base, permissions: ["command:execute", "server:ssh"] })).toBe(false);
    expect(mayRollbackOthersConfigChange({ ...base, permissions: ["server:write", "command:create"] })).toBe(false);
    // The source is still looked up inside the caller's customer, and the server in their own connect scope.
    const rollback = read("src/lib/ai/hosted-config-rollback.ts");
    expect(rollback).toMatch(/where: \{ id: sourceActionId, \.\.\.requesterScope, \.\.\.actionScope \}/);
    expect(rollback).toMatch(/AND: \[serverTeamWhere\(scope, "connect"\)\]/);
  });
});
