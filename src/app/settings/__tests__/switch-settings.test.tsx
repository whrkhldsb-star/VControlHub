import { fireEvent, render, screen } from "@testing-library/react";
import { expect, it, vi } from "vitest";

import { ToastProvider } from "@/components/toast-provider";
import { I18nProvider } from "@/lib/i18n/provider";

vi.mock("@/lib/http/api-client", () => ({ api: { patch: vi.fn() } }));
vi.mock("next/navigation", () => ({ useRouter: () => ({ refresh: vi.fn() }) }));

import { SettingsClient } from "../settings-client";

const show = (sectionId: string, settings: Record<string, string>) => render(
	<I18nProvider initialLocale="zh"><ToastProvider>
		<SettingsClient visibleSectionIds={[sectionId]} settings={settings} canManage showCategoryNav={false} />
	</ToastProvider></I18nProvider>,
);

it("names a switch among a section's fields once and says what it does", () => {
	show("alerts", { "alerts.pushApprovals": "false" });
	const name = "有操作等你确认时也推送";
	expect(screen.getAllByText(name)).toHaveLength(1);
	const control = screen.getByRole("switch", { name });
	expect(control).toHaveAccessibleDescription("命令等待审批、AI 助手等待确认时，也发到已启用的邮件、Telegram、微信和 QQ。");
	fireEvent.click(control);
	expect(control).toBeChecked();
});

it("holds a switch that belongs to a channel that is off", () => {
	show("smtp", { "smtp.enabled": "false", "smtp.requireTls": "false" });
	fireEvent.click(screen.getByLabelText("展开“邮件通知（SMTP）”设置区"));
	expect(screen.getByRole("switch", { name: "启用 SMTP" })).toBeEnabled();
	expect(screen.getByRole("switch", { name: "必须加密连接" })).toBeDisabled();
});
