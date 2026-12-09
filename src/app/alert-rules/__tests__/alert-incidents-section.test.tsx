import { screen } from "@testing-library/react";
import userEvent from "@testing-library/user-event";
import { beforeEach, describe, expect, it, vi } from "vitest";

import { renderWithI18n as render } from "@/lib/i18n/__tests__/test-helpers";

import { AlertIncidentsSection, incidentRowId } from "../alert-incidents-section";
import type { AlertIncident } from "../alert-rule-types";

function incident(id: string, overrides: Partial<AlertIncident> = {}): AlertIncident {
	return {
		id, ruleId: "rule_1", ruleName: "cpu guard", serverName: `web-${id}`, metric: "cpu_usage", status: "OPEN", level: 1,
		title: "CPU high", message: "cpu high", value: 97, threshold: 90, operator: "gte", acknowledgedAt: null,
		acknowledgedBy: null, escalatedAt: null, createdAt: "2026-11-01T00:00:00.000Z", canAcknowledge: true, ownedByPlatform: false,
		...overrides,
	};
}

const actions = { incidentsLoading: false, busyAction: null, loadIncidents: vi.fn(async () => undefined), ackIncident: vi.fn(async () => undefined) };

describe("AlertIncidentsSection", () => {
	beforeEach(() => {
		vi.clearAllMocks();
		Element.prototype.scrollIntoView = vi.fn();
	});

	describe("S4-P2-1: an incident of a platform rule", () => {
		it("shows “managed by platform” where the acknowledge button could only answer “not found”", async () => {
			render(<AlertIncidentsSection {...actions} incidents={[
				incident("own"),
				incident("platform", { canAcknowledge: false, ownedByPlatform: true }),
			]} />);

			expect(screen.getAllByRole("button", { name: "确认" })).toHaveLength(1);
			const badge = screen.getByText("由平台处理");
			expect(badge).toHaveAttribute("title", expect.stringContaining("由平台管理员确认和处理"));
			await userEvent.click(screen.getByRole("button", { name: "确认" }));
			expect(actions.ackIncident).toHaveBeenCalledWith("own", "2026-11-01T00:00:00.000Z");
		});

		it("treats a list without the field (an older answer) as acknowledgeable", () => {
			render(<AlertIncidentsSection {...actions} incidents={[incident("old", { canAcknowledge: undefined })]} />);
			expect(screen.getByRole("button", { name: "确认" })).toBeInTheDocument();
		});
	});

	describe("S4-P2-2: the incident a notification linked to", () => {
		it("marks and scrolls to the linked incident", () => {
			render(<AlertIncidentsSection {...actions} incidents={[incident("a"), incident("b")]} focusIncidentId="b" />);
			const row = document.getElementById(incidentRowId("b"))!;
			expect(row).toHaveAttribute("aria-current", "true");
			expect(document.getElementById(incidentRowId("a"))).not.toHaveAttribute("aria-current");
			expect(Element.prototype.scrollIntoView).toHaveBeenCalledTimes(1);
			expect(screen.queryByTestId("incident-focus-notice")).not.toBeInTheDocument();
		});

		it("opens the list far enough to show a linked incident below the first twenty", () => {
			const many = Array.from({ length: 25 }, (_, index) => incident(`i${index}`));
			render(<AlertIncidentsSection {...actions} incidents={many} focusIncidentId="i23" />);
			expect(document.getElementById(incidentRowId("i23"))).toHaveAttribute("aria-current", "true");
			expect(screen.queryByRole("button", { name: /显示全部/ })).not.toBeInTheDocument();
		});

		it("says that the linked incident has resolved, and when", () => {
			render(<AlertIncidentsSection {...actions} focusIncidentId="gone" incidents={[
				incident("a"),
				incident("gone", { status: "RESOLVED", serverName: "db-01", resolvedAt: "2026-11-02T03:04:00.000Z" }),
			]} />);
			const notice = screen.getByTestId("incident-focus-notice");
			expect(notice).toHaveTextContent("这条告警已恢复");
			expect(notice).toHaveTextContent(/“db-01 · .+”已于 .+ 恢复，无需处理。/);
			expect(Element.prototype.scrollIntoView).not.toHaveBeenCalled();
		});

		it("says when the linked incident is not in the list at all, and lets the notice be closed", async () => {
			render(<AlertIncidentsSection {...actions} incidents={[incident("a")]} focusIncidentId="unknown" />);
			expect(screen.getByTestId("incident-focus-notice")).toHaveTextContent("未找到通知中的告警事件");
			await userEvent.click(screen.getByRole("button", { name: "关闭" }));
			expect(screen.queryByTestId("incident-focus-notice")).not.toBeInTheDocument();
		});

		it("does not call an incident missing before the list has been read", () => {
			render(<AlertIncidentsSection {...actions} incidents={[]} incidentsLoaded={false} focusIncidentId="a" />);
			expect(screen.queryByTestId("incident-focus-notice")).not.toBeInTheDocument();
		});
	});

	it("stops reporting unsent channels once the incident is acknowledged", () => {
		const pending = { pendingNotifyChannels: ["email"], nextNotifyAt: null };
		render(<AlertIncidentsSection {...actions} incidents={[
			incident("open", pending),
			incident("acked", { ...pending, status: "ACKNOWLEDGED" }),
		]} />);
		expect(screen.getAllByText(/已停止重试/)).toHaveLength(1);
	});
});
