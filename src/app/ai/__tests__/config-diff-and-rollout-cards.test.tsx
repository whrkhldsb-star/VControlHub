import { fireEvent, screen, within } from "@testing-library/react";
import { describe, expect, it, vi } from "vitest";

import { renderWithI18n as render } from "@/lib/i18n/__tests__/test-helpers";
import { AiConfigDiff } from "../ai-config-diff";
import { approvalDetails, canRollbackConfig, configChangeOf, configPreviewOf, multiTargetSummary } from "../ai-hosted-action-utils";
import { AiConfigRollbackButton, AiLiveActionPanel } from "../ai-live-action-panel";
import { AiToolApprovalCard } from "../ai-tool-approval-card";
import type { ConfigPreview, HostedActionLive, ToolApprovalNeeded } from "../ai-types";
import type { TrackedAction } from "../hooks/use-hosted-action-tracker";

const BEFORE = "a".repeat(64);
const AFTER = "b".repeat(64);

const preview = (overrides: Partial<ConfigPreview> = {}): ConfigPreview => ({
  v: 1,
  status: "diff",
  path: "/etc/nginx/nginx.conf",
  protected: false,
  beforeSha256: BEFORE,
  afterSha256: AFTER,
  diff: "--- a/etc/nginx/nginx.conf\n+++ b/etc/nginx/nginx.conf\n@@ -1,2 +1,2 @@\n-worker_processes 1;\n+worker_processes 2;\n events {}\n",
  truncated: false,
  added: 1,
  removed: 1,
  notice: null,
  ...overrides,
});

describe("AiConfigDiff", () => {
  it("colours added, removed and hunk lines and shows both SHA-256 badges", () => {
    const { container } = render(<AiConfigDiff preview={preview()} />, { locale: "en" });
    expect(screen.getByText("/etc/nginx/nginx.conf")).toBeInTheDocument();
    expect(container.querySelector("[data-diff-line='add']")).toHaveTextContent("+worker_processes 2;");
    expect(container.querySelector("[data-diff-line='remove']")).toHaveTextContent("-worker_processes 1;");
    expect(container.querySelector("[data-diff-line='hunk']")).toHaveTextContent("@@ -1,2 +1,2 @@");
    expect(container.querySelector("[data-sha='before']")).toHaveAttribute("title", BEFORE);
    expect(container.querySelector("[data-sha='after']")).toHaveAttribute("title", AFTER);
    expect(screen.getByText("+1")).toBeInTheDocument();
    expect(screen.getByText("-1")).toBeInTheDocument();
  });

  it("shows the protected-file notice instead of any content", () => {
    const { container } = render(<AiConfigDiff preview={preview({ status: "protected", protected: true, diff: null, beforeSha256: null, notice: "protected_not_read" })} />, { locale: "en" });
    expect(screen.getByText("Protected credential-type file")).toBeInTheDocument();
    expect(screen.getByText("Protected file")).toBeInTheDocument();
    expect(container.querySelector("[data-diff-line]")).toBeNull();
    expect(container.querySelector("[data-sha='before']")).toHaveTextContent("none");
  });

  it("says when the diff was truncated, or could not be taken", () => {
    render(<AiConfigDiff preview={preview({ truncated: true })} />, { locale: "en" });
    expect(screen.getByText("The diff is long; only its beginning is shown.")).toBeInTheDocument();
    render(<AiConfigDiff preview={preview({ status: "unavailable", diff: null, beforeSha256: null })} />, { locale: "en" });
    expect(screen.getByText(/could not be read/)).toBeInTheDocument();
  });
});

describe("config and multi-target card helpers", () => {
  it("reads the preview from params and hides the full content when a diff exists", () => {
    const params = { configPath: "/etc/nginx/nginx.conf", content: "worker_processes 2;", configPreview: preview() };
    expect(configPreviewOf(params)?.status).toBe("diff");
    expect(approvalDetails("modify_config", params).map((row) => row.labelKey)).not.toContain("aiPage.approvalConfigContent");
    const noPreview = { configPath: "/srv/app/.env", content: "TOKEN=x", configPreview: preview({ status: "protected", diff: null }) };
    expect(approvalDetails("modify_config", noPreview).map((row) => row.labelKey)).toContain("aiPage.approvalConfigContent");
    expect(configPreviewOf({ configPreview: "nope" })).toBeNull();
  });

  it("offers rollback only for an applied change with a backup", () => {
    const result = JSON.stringify({ configChange: { v: 1, path: "/etc/x.conf", protected: false, beforeSha256: BEFORE, afterSha256: AFTER, backupId: "cfg_1234567890", status: "applied" } });
    expect(configChangeOf(result)).toMatchObject({ backupId: "cfg_1234567890", status: "applied" });
    expect(canRollbackConfig({ actionType: "modify_config", status: "COMPLETED", result })).toBe(true);
    expect(canRollbackConfig({ actionType: "modify_config", status: "FAILED", result })).toBe(false);
    expect(canRollbackConfig({ actionType: "execute_command", status: "COMPLETED", result })).toBe(false);
    expect(canRollbackConfig({ actionType: "modify_config", status: "COMPLETED", result: JSON.stringify({ configChange: { path: "/x", backupId: null, status: "failed:before_changed" } }) })).toBe(false);
  });

  it("keeps the model's target order on a multi-target card", () => {
    const summary = multiTargetSummary({
      serverIds: ["c", "a"], canaryFirst: true, stopOnFailure: true, maxConcurrency: 2,
      serverSnapshots: [{ id: "a", name: "alpha", host: "10.0.0.1" }, { id: "c", name: "charlie", host: "10.0.0.3" }],
    });
    expect(summary?.targets.map((target) => target.name)).toEqual(["charlie", "alpha"]);
    expect(multiTargetSummary({ serverId: "a" })).toBeNull();
  });
});

describe("AiToolApprovalCard (R20)", () => {
  const base = (overrides: Partial<ToolApprovalNeeded>): ToolApprovalNeeded => ({
    toolCallId: "tc", actionId: "act", actionName: "Modify config file", actionType: "modify_config", riskLevel: "high",
    effectiveRisk: "high", params: {}, server: { name: "web-1", host: "10.0.0.1" }, ...overrides,
  });

  it("renders the diff preview on a modify_config card", () => {
    const { container } = render(<AiToolApprovalCard approval={base({ params: { configPath: "/etc/nginx/nginx.conf", content: "worker_processes 2;", configPreview: preview() } })} busy={false} onDecide={vi.fn()} />, { locale: "en" });
    expect(container.querySelector("[data-config-diff='diff']")).not.toBeNull();
    expect(container.querySelector("[data-diff-line='add']")).toHaveTextContent("+worker_processes 2;");
  });

  it("requires the critical acknowledgement for a protected file", () => {
    const onDecide = vi.fn();
    render(<AiToolApprovalCard
      approval={base({ effectiveRisk: "critical", riskLevel: "critical", params: { configPath: "/srv/app/.env", content: "TOKEN=x", configPreview: preview({ status: "protected", protected: true, diff: null, beforeSha256: null }) } })}
      busy={false}
      onDecide={onDecide}
    />, { locale: "en" });
    const buttons = screen.getAllByRole("button");
    const confirm = buttons[buttons.length - 1]!;
    expect(confirm).toBeDisabled();
    fireEvent.click(screen.getByRole("checkbox"));
    expect(confirm).toBeEnabled();
    fireEvent.click(confirm);
    expect(onDecide).toHaveBeenCalledWith(expect.anything(), "confirm", { acknowledgeCritical: true });
  });

  it("lists the ordered targets of a multi-server command with its canary and rollout", () => {
    const { container } = render(<AiToolApprovalCard
      approval={base({
        actionType: "execute_command", actionName: "Execute command", riskLevel: "medium",
        params: {
          serverId: "srv_b", serverIds: ["srv_b", "srv_a"], command: "uptime", reason: "check",
          serverSnapshots: [{ id: "srv_a", name: "alpha", host: "10.0.0.1" }, { id: "srv_b", name: "bravo", host: "10.0.0.2" }],
          canaryFirst: true, stopOnFailure: true, maxConcurrency: 2,
        },
      })}
      busy={false}
      onDecide={vi.fn()}
    />, { locale: "en" });
    const plan = container.querySelector("[data-multi-target='2']") as HTMLElement;
    expect(plan).not.toBeNull();
    const items = within(plan).getAllByRole("listitem");
    expect(items[0]).toHaveTextContent("bravo");
    expect(items[0]).toHaveTextContent("Canary");
    expect(items[1]).toHaveTextContent("alpha");
    expect(plan).toHaveTextContent("Stops on failure");
    expect(plan).toHaveTextContent("2 at a time");
    expect(screen.getByText(/2 servers: bravo, alpha/)).toBeInTheDocument();
  });
});

describe("AiLiveActionPanel (R20)", () => {
  const settled = (live: HostedActionLive, overrides: Partial<TrackedAction> = {}): TrackedAction => ({
    actionId: "act-1", conversationId: "conv-1", phase: "settled", status: live.action.status, commandRequestId: "cmd-1",
    autoContinue: false, live, pollFailed: false, cancel: "idle", ...overrides,
  });

  it("shows the rollout, each target's order, the canary and why the rest were skipped", () => {
    const live: HostedActionLive = {
      action: { id: "act-1", status: "FAILED", actionType: "execute_command" },
      command: {
        id: "cmd-1", status: "FAILED", command: "uptime", origin: "AI_CHAT", riskLevel: "low", decisionSource: "REQUESTER_CONFIRMED",
        rollout: { canaryFirst: true, maxConcurrency: 2, stopOnFailure: true, haltReason: "CANARY_FAILED", haltedAt: null, total: 2, completed: 0, failed: 1, skipped: 1, running: 0 },
        targets: [
          { id: "t1", serverId: "a", serverName: "alpha", status: "FAILED", exitCode: 1, outcomeUnknown: false, stdout: null, stderr: "boom", finishedAt: null, dispatchOrder: 0, skipReason: null },
          { id: "t2", serverId: "b", serverName: "bravo", status: "CANCELLED", exitCode: null, outcomeUnknown: false, stdout: null, stderr: null, finishedAt: null, dispatchOrder: 1, skipReason: "CANARY_FAILED" },
        ],
      },
    };
    const { container } = render(<AiLiveActionPanel action={settled(live)} canCancel onCancel={vi.fn()} />, { locale: "en" });
    expect(container.querySelector("[data-rollout]")).toHaveTextContent("0/2 done");
    expect(container.querySelector("[data-halt-reason='CANARY_FAILED']")).toHaveTextContent("Halted: the canary failed");
    expect(container.querySelector("[data-skip-reason='CANARY_FAILED']")).toHaveTextContent("Skipped: the canary failed");
    expect(screen.getByText("#1")).toBeInTheDocument();
    expect(screen.getByText("#2")).toBeInTheDocument();
  });

  it("offers a one-click rollback on a completed config change and shows the path instead of the program", () => {
    const onRollback = vi.fn();
    const live: HostedActionLive = {
      action: {
        id: "act-1", status: "COMPLETED", actionType: "modify_config",
        result: JSON.stringify({ configChange: { v: 1, path: "/etc/x.conf", protected: false, beforeSha256: BEFORE, afterSha256: AFTER, backupId: "cfg_1234567890", status: "applied" } }),
      },
      command: { id: "cmd-1", status: "COMPLETED", command: "/etc/x.conf", commandHidden: true, origin: "AI_CHAT", riskLevel: "high", decisionSource: "SELF_REVIEW", targets: [] },
    };
    render(<AiLiveActionPanel action={settled(live)} canCancel onCancel={vi.fn()} onRollback={onRollback} />, { locale: "en" });
    expect(screen.getByText("Config file: /etc/x.conf")).toBeInTheDocument();
    fireEvent.click(screen.getByRole("button", { name: "Roll back config" }));
    expect(onRollback).toHaveBeenCalledWith("act-1", undefined);
  });

  it("offers no rollback for a running or failed change", () => {
    const live: HostedActionLive = {
      action: { id: "act-1", status: "FAILED", actionType: "modify_config", result: JSON.stringify({ configChange: { path: "/x", backupId: null, status: "failed:before_changed" } }) },
      command: null,
    };
    render(<AiLiveActionPanel action={settled(live)} canCancel onCancel={vi.fn()} onRollback={vi.fn()} />, { locale: "en" });
    expect(screen.queryByRole("button", { name: "Roll back config" })).not.toBeInTheDocument();
  });

  it("the standalone rollback button sends force only when asked and locks once requested", () => {
    const onRollback = vi.fn();
    const { rerender } = render(<AiConfigRollbackButton actionId="act-src" force onRollback={onRollback} />, { locale: "en" });
    fireEvent.click(screen.getByRole("button", { name: "Force rollback" }));
    expect(onRollback).toHaveBeenCalledWith("act-src", { force: true });
    rerender(<AiConfigRollbackButton actionId="act-src" state="requested" onRollback={onRollback} />);
    expect(screen.getByRole("button", { name: "Roll back config" })).toBeDisabled();
  });
});
