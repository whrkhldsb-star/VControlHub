/**
 * FieldDef 风险等级 + rollbackable + 字段级恢复默认.
 *
 * 重点：
 *  - riskLevel: low 不渲染 badge, medium/high 渲染 + role="img" via aria-label
 *  - rollbackable: 推断 (有 defaultValue 且非 password) + 显式 false 关闭
 *  - 恢复默认按钮: 当前已是 defaultValue 时禁用, 避免无操作
 */

import { describe, expect, it, vi } from "vitest";
import { render, screen } from "@testing-library/react";
import userEvent from "@testing-library/user-event";
import React from "react";

import { I18nProvider } from "@/lib/i18n/provider";
import { FieldRiskBadge, FieldRollbackButton } from "@/app/settings/settings-field-risk";
import { SETTINGS_SCHEMA, type FieldDef } from "@/app/settings/field-schema";

const wrap = (ui: React.ReactNode) => render(<I18nProvider initialLocale="zh">{ui}</I18nProvider>);

describe("FieldRiskBadge", () => {
  it("returns null for undefined or low", () => {
    const { container: c1 } = wrap(<FieldRiskBadge level={undefined} />);
    expect(c1.firstChild).toBeNull();
    const { container: c2 } = wrap(<FieldRiskBadge level="low" />);
    expect(c2.firstChild).toBeNull();
  });

  it("renders medium badge with warning tone and data-risk='medium'", () => {
    wrap(<FieldRiskBadge level="medium" />);
    const badge = screen.getByLabelText("中风险");
    expect(badge.getAttribute("data-risk")).toBe("medium");
    expect(badge.className).toContain("var(--warning)");
  });

  it("renders high badge with danger tone and data-risk='high'", () => {
    wrap(<FieldRiskBadge level="high" />);
    const badge = screen.getByLabelText("高风险");
    expect(badge.getAttribute("data-risk")).toBe("high");
    expect(badge.className).toContain("var(--danger)");
  });

  it("includes a sr-only text so screen readers read '高风险' / '中风险'", () => {
    const { rerender } = wrap(<FieldRiskBadge level="high" />);
    expect(screen.getByText("高风险")).toBeInTheDocument();
    rerender(
      <I18nProvider initialLocale="zh">
        <FieldRiskBadge level="medium" />
      </I18nProvider>,
    );
    expect(screen.getByText("中风险")).toBeInTheDocument();
  });
});

describe("FieldRollbackButton", () => {
  function makeField(overrides: Partial<FieldDef> = {}): FieldDef {
    return {
      key: "test.field",
      labelKey: "测试字段",
      type: "text",
      defaultValue: "默认值",
      ...overrides,
    };
  }

  it("renders for fields with defaultValue (non-password)", () => {
    wrap(<FieldRollbackButton field={makeField()} value="改过的值" onChange={() => {}} disabled={false} />);
    expect(screen.getByRole("button", { name: /恢复 测试字段 到默认值/ })).toBeInTheDocument();
  });

  it("does NOT render for password fields by default", () => {
    wrap(
      <FieldRollbackButton
        field={makeField({ type: "password" })}
        value="secret"
        onChange={() => {}}
        disabled={false}
              />,
    );
    expect(screen.queryByRole("button", { name: /恢复/ })).toBeNull();
  });

  it("does NOT render when field.rollbackable=false even with defaultValue", () => {
    wrap(
      <FieldRollbackButton
        field={makeField({ rollbackable: false })}
        value="改过的值"
        onChange={() => {}}
        disabled={false}
              />,
    );
    expect(screen.queryByRole("button", { name: /恢复/ })).toBeNull();
  });

  it("does NOT render when field.defaultValue is undefined", () => {
    wrap(
      <FieldRollbackButton
        field={makeField({ defaultValue: undefined })}
        value=""
        onChange={() => {}}
        disabled={false}
              />,
    );
    expect(screen.queryByRole("button", { name: /恢复/ })).toBeNull();
  });

  it("cannot be used when the value already equals the default", () => {
    wrap(
      <FieldRollbackButton
        field={makeField()}
        value="默认值"
        onChange={() => {}}
        disabled={false}
              />,
    );
    const btn = screen.getByRole("button", { name: /恢复/ });
    expect(btn).toHaveAttribute("aria-disabled", "true");
  });

  it("cannot be used when the value is empty (treats empty as 'no value yet')", () => {
    wrap(
      <FieldRollbackButton
        field={makeField()}
        value=""
        onChange={() => {}}
        disabled={false}
              />,
    );
    const btn = screen.getByRole("button", { name: /恢复/ });
    expect(btn).toHaveAttribute("aria-disabled", "true");
  });

  it("calls onChange with defaultValue when clicked", async () => {
    const user = userEvent.setup();
    const onChange = vi.fn();
    wrap(
      <FieldRollbackButton
        field={makeField({ defaultValue: "原始默认" })}
        value="被改过"
        onChange={onChange}
        disabled={false}
              />,
    );
    await user.click(screen.getByRole("button", { name: /恢复/ }));
    expect(onChange).toHaveBeenCalledWith("原始默认");
  });

  it("respects the parent disabled prop", () => {
    wrap(
      <FieldRollbackButton
        field={makeField()}
        value="different"
        onChange={() => {}}
        disabled={true}
              />,
    );
    expect(screen.getByRole("button", { name: /恢复/ })).toBeDisabled();
  });
});

describe("SETTINGS_SCHEMA risk classification (TR-014 schema audit)", () => {
  it("marks exactly the documented high-risk fields", () => {
    const expectedHigh = new Set([
      "session.timeout",
      "password.minLength",
      "smtp.pass",
      "runtime.commandExecutionTimeoutMs",
      "runtime.commandStaleRunningAfterMs",
      "runtime.sshIdleTimeoutSec",
      "runtime.rdpIdleTimeoutSec",
      "runtime.rdpMaxSessionSec",
      // 异地备份的 accessKeyId / secretAccessKey 改错会导致推送失败
      "offsite.accessKeyId",
      "offsite.secretAccessKey",
      // ai.ops.mode 切到 autonomous 后 AI 会自动执行白名单内的安全动作, 风险高
      "ai.ops.mode",
      "command.approvalPolicy", "ai.commandApprovalPolicy", "deploy.approvalPolicy", "command.selfReview", "command.maskOutputAtRest",
      "ai.maxAutomationMode", "ai.maxFullAutoTtlMinutes", "ai.fullAutoAllowCritical",
      // Telegram Bot Token 错会让所有 Telegram 告警失败; 改后无法立即验证
      "telegram.botToken",
      // The same for the key of a WeChat push service and the secret of a QQ bot.
      "wechat.key",
      "qq.appSecret",
      // 2026-10 settings expansion: lockout thresholds and the remember-me lifetime gate access;
      // the host-key pin can refuse every unpinned server; the upload cap, sampling interval
      // and audit retention change capacity, load and compliance posture.
      "security.loginLockoutClientFailures",
      "security.loginLockoutAccountFailures",
      "security.loginLockoutMinutes",
      "security.rememberSessionTtlSeconds",
      "security.sshEnforceHostKeyPin",
      // Decides whether sync hands target servers' own credentials to source servers.
      "sync.targetAuthDefault",
      // A wrong Turnstile key can keep every administrator out of the console.
      "security.turnstileSiteKey",
      "security.turnstileSecretKey",
      "storage.uploadMaxBytes",
      "monitoring.healthSampleIntervalMinutes",
      "retention.auditLogDays",
      ]);
    const allHigh: string[] = [];
    for (const section of SETTINGS_SCHEMA) {
      for (const field of section.fields) {
        if (field.riskLevel === "high") allHigh.push(field.key);
      }
    }
    expect(new Set(allHigh)).toEqual(expectedHigh);
  });

  it("marks all password.requireXxx switches as medium risk", () => {
    for (const section of SETTINGS_SCHEMA) {
      for (const field of section.fields) {
        if (field.key.startsWith("password.require")) {
          expect(field.riskLevel, `${field.key} should be medium`).toBe("medium");
        }
      }
    }
  });

  it("every runtime.* field has a risk level (low/medium/high)", () => {
    for (const section of SETTINGS_SCHEMA) {
      for (const field of section.fields) {
        if (field.key.startsWith("runtime.")) {
          expect(field.riskLevel, `${field.key} missing riskLevel`).toBeDefined();
          expect(["low", "medium", "high"]).toContain(field.riskLevel);
        }
      }
    }
  });
});
