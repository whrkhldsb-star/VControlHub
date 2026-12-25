import { screen } from "@testing-library/react";
import { expect, it, vi } from "vitest";
import { AI_OPS_ACTION_LEASE_MS, type AiOpsLogRecord, type AiOpsRecommendedAction } from "@/lib/ai/ops/types";
import { renderWithI18n } from "@/lib/i18n/__tests__/test-helpers";
import { useI18n } from "@/lib/i18n/use-locale";
import { AiOpsDetailSection, AiOpsSettingsSection } from "../ai-ops-sections";

const time = "2026-12-20T00:01:00.000Z";
const log: AiOpsLogRecord = {
  id: "log", createdAt: time, updatedAt: time, mode: "autonomous", triggerType: "scheduled",
  status: "warning", findings: [], notes: null, errorMessage: null, providerId: null,
  startedAt: time, completedAt: time, durationMs: 12, triggeredById: null,
  actions: [
    { id: "resource.high-cpu.autonomous", action: "alert.evaluate", risk: "low", executed: true,
      executedAt: time, jobId: "job", jobStatus: "COMPLETED" },
    { id: "job.stale-accumulation.autonomous", action: "cache.purge:stale", risk: "low",
      executed: false, result: "Withheld because provider analysis is unavailable" },
  ],
};

function Panel({ selectedLog = log }: { selectedLog?: AiOpsLogRecord }) {
  const { t } = useI18n();
  return <>
    <AiOpsDetailSection t={t} selectedLog={selectedLog} canManage executing={null} onExecuteAction={vi.fn()} />
    <AiOpsSettingsSection settings={{ mode: "autonomous", providerId: null, scanScheduleHour: 2 }}
      providerOptions={[]} editingProvider="" canManage savingSettings={false}
      setSettings={vi.fn()} setEditingProvider={vi.fn()} onSaveSettings={vi.fn()} t={t} />
  </>;
}

it("shows the scope and stop control above save, with receipts and withheld reasons under autonomous activity", () => {
  renderWithI18n(<Panel />);
  expect(screen.getByText(/重新评估告警.*通知.*7 天.*告警规则联动的 Playbook.*切回“建议模式”并保存/)).toBeInTheDocument();
  expect(screen.getByText("自主运维记录")).toBeInTheDocument();
  expect(screen.queryByText("推荐动作")).toBeNull();
  expect(screen.getByText("已完成")).toBeInTheDocument();
  expect(screen.getByText(/未提交，提供商分析不可用/)).toBeInTheDocument();
  expect(screen.getByRole("link", { name: "查看任务" })).toBeInTheDocument();
  expect(screen.getByRole("time")).toHaveAttribute("datetime", time);
});

it("keeps an autonomous receipt separate on a retry that completed in recommendation mode", () => {
  renderWithI18n(<Panel selectedLog={{ ...log, mode: "recommendation", actions: [
    { ...log.actions[0]!, requiresApproval: false },
    { id: "backup.failure.reco", action: "alert.evaluate", risk: "low", requiresApproval: false },
  ] }} />);
  expect(screen.getByText("自主运维记录")).toBeInTheDocument();
  expect(screen.getByText("推荐动作")).toBeInTheDocument();
  expect(screen.getAllByRole("button", { name: "执行" })).toHaveLength(1);
});

it("offers a recommendation again once an interrupted submission's lease has lapsed", () => {
  const claimed = (id: string, ageMs: number): AiOpsRecommendedAction => ({
    id, action: "alert.evaluate", risk: "low", requiresApproval: false, result: "in_progress", leaseId: `lease-${id}`,
    executedAt: new Date(Date.now() - ageMs).toISOString(),
  });
  renderWithI18n(<Panel selectedLog={{ ...log, mode: "recommendation", actions: [
    claimed("backup.failure.reco", 60_000),
    claimed("resource.high-disk.reco", AI_OPS_ACTION_LEASE_MS + 60_000),
  ] }} />);
  // The recent claim is still submitting; the interrupted one can be submitted again.
  expect(screen.getAllByText("提交中")).toHaveLength(1);
  expect(screen.getAllByRole("button", { name: "执行" })).toHaveLength(1);
});
