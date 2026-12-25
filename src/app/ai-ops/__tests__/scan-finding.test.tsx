import { screen } from "@testing-library/react";
import { expect, it } from "vitest";
import { renderWithI18n } from "@/lib/i18n/__tests__/test-helpers";
import { ScanActionHeading, ScanFinding } from "../scan-finding";

const finding = {
  id: "resource.high-disk", severity: "critical" as const,
  title: "Insufficient disk space", body: "1 server(s) have disk usage above 85%",
};

it("translates historical counts and actions without inventing old measurements", () => {
  renderWithI18n(<>
    <ScanFinding finding={finding} />
    <ScanActionHeading action={{ id: "resource.high-disk.reco", action: "alert.evaluate", risk: "high", requiresApproval: true, reason: finding.body }} />
  </>);
  expect(screen.getByText(/1 台服务器的磁盘使用率超过 85%/)).toBeInTheDocument();
  expect(screen.getByText("重新评估告警规则")).toBeInTheDocument();
  expect(screen.queryByText(finding.body)).toBeNull();
  expect(screen.queryByRole("link")).toBeNull();
});

it("shows the captured reading, timestamp and exact inventory link in English", () => {
  const sample = { serverId: "web/1", name: "Storage", sampledAt: "2026-12-20T12:30:00.000Z", value: 91 };
  renderWithI18n(<ScanFinding finding={{ ...finding, count: 2, samples: [sample] }} />, { locale: "en" });
  expect(screen.getByText(/Servers above 85% disk usage: 2/)).toBeInTheDocument();
  expect(screen.getByRole("link", { name: sample.name })).toHaveAttribute("href", "/servers?serverId=web%2F1");
  expect(screen.getByText("91%")).toBeInTheDocument();
  expect(screen.getByText(/Sampled/)).toHaveAttribute("datetime", sample.sampledAt);
});
