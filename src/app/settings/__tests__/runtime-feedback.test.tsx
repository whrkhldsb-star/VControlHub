import { fireEvent, screen } from "@testing-library/react";
import { expect, it, vi } from "vitest";

import { api } from "@/lib/http/api-client";
import { renderWithI18n as render } from "@/lib/i18n/__tests__/test-helpers";
import { t } from "@/lib/i18n/translations";
import { RUNTIME_SETTING_KEYS } from "@/lib/settings/runtime-definitions";
import { runtimeSummaryLabels } from "@/lib/settings/runtime-labels";
import { smtpTestFailureCode } from "@/lib/settings/runtime-channel-test";
import { resolveRuntimeSettingSummary } from "@/lib/settings/runtime-values";
import { InputField } from "../settings-fields";
import { ChannelTestPanel } from "../settings-section-extras";

vi.mock("@/lib/http/api-client", () => ({ api: { post: vi.fn() } }));

it.each([
  ["zh", "30 分钟", "来源：系统默认值", "对此后新建的告警规则生效，已有规则不变", "1–1440 分钟"],
  ["en", "30 minutes", "Source: System default", "For alert rules created from now on; existing rules keep theirs", "1–1440 minutes"],
] as const)("renders the runtime value, source, timing and range in %s", (locale, value, source, when, range) => {
  const key = "alerts.defaultEscalationMinutes";
  const summary = resolveRuntimeSettingSummary(key);
  const { container } = render(
    <InputField field={{ key, type: "number", labelKey: "settingsClient.field.alerts.defaultEscalationMinutes.label" }}
      value="30" disabled={false} helperText={undefined} onChange={vi.fn()} showHighRiskWarning={false}
      onHighRiskBlur={vi.fn()} runtimeSummary={{ ...summary, value: 30, source: "default" }} />,
    { locale },
  );
  for (const text of [value, source, when, range]) expect(container).toHaveTextContent(text);
});

it("translates every runtime setting and keeps the plural unit for ranges", () => {
  for (const key of RUNTIME_SETTING_KEYS) {
    const summary = resolveRuntimeSettingSummary(key);
    const labels = runtimeSummaryLabels(summary, (key, vars) => t(key, "zh", vars));
    expect(labels.applies, key).toMatch(/[一-龥]/);
    expect(labels.unit, key).toMatch(/[一-龥]/);
  }
  const one = resolveRuntimeSettingSummary("alerts.defaultEscalationMinutes", "1");
  expect(runtimeSummaryLabels(one, (key, vars) => t(key, "en", vars))).toMatchObject({
    unit: "minute", rangeUnit: "minutes", source: "Database setting",
  });
});

it.each([
  ["EDNS", "解析 SMTP 主机超时"],
  ["EAUTH", "SMTP 身份验证失败"],
  ["ETLS", "无法建立加密连接"],
  ["ECONNECTION", "无法连接到 SMTP 服务器"],
  ["ETIMEDOUT", "连接 SMTP 服务器超时"],
  ["unknown", "邮件发送失败"],
])("shows a localized explanation and selectable transport detail for %s", async (code, explanation) => {
  const error = "DNS lookup for mail.example.invalid timed out";
  const errorCode = smtpTestFailureCode(Object.assign(new Error(error), { code, originalCode: "ETIMEOUT" }));
  vi.mocked(api.post).mockResolvedValueOnce({ ok: false, delivered: [], failed: [], error, errorCode });
  render(<ChannelTestPanel channel="smtp" settings={{}} />);
  fireEvent.click(screen.getByRole("button", { name: "发送测试" }));
  expect(await screen.findByText(new RegExp(explanation))).toBeVisible();
  const detail = screen.getByText(error);
  expect(detail).not.toBeVisible();
  fireEvent.click(screen.getByText("技术详情"));
  expect(detail).toBeVisible();
  expect(detail).toHaveClass("select-all");
});

it("keeps the delivered and failed chat IDs separate from the redacted diagnostic", async () => {
  vi.mocked(api.post).mockResolvedValueOnce({
    ok: false, delivered: ["chat-a"], failed: [{ target: "chat-b", reason: "Telegram API error: ***", transport: true }],
  });
  render(<ChannelTestPanel channel="telegram" settings={{}} />, { locale: "en" });
  fireEvent.click(screen.getByRole("button", { name: "Send test" }));
  expect(await screen.findByText(/chat-a.*chat-b.*Check the bot token/)).toBeVisible();
  expect(screen.getByText(/Telegram API error/)).not.toBeVisible();
});
