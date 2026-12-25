import { render, screen } from "@testing-library/react";
import { expect, it } from "vitest";

import { FleetResourceSummary } from "../health-dashboard-parts";

it("averages each online reading independently and keeps zero distinct from missing data", () => {
  const server = { serverName: "node", host: "localhost", enabled: true, lastCheck: "" };
  render(<FleetResourceSummary t={key => key} overview={{
    total: 3, online: 2, offline: 1, critical: 0, warning: 0,
    servers: [
      { ...server, serverId: "a", status: "healthy", cpu: 0, loadAvg1m: 0 },
      { ...server, serverId: "b", status: "healthy", diskMax: 64, loadAvg1m: 2 },
      { ...server, serverId: "c", status: "offline", cpu: 30, mem: 20, loadAvg1m: 8 },
    ],
  }} />);
  const metric = (name: string) => screen.getByText(`healthPage.fleet.${name}`).nextElementSibling;
  expect(metric("avgCpu")).toHaveTextContent("0%");
  expect(metric("avgDisk")).toHaveTextContent("64%");
  expect(metric("avgMem")).toHaveTextContent("—");
  expect(metric("avgLoad")).toHaveTextContent(/^1$/);
  expect(screen.getByText(/healthPage.fleet.netIn/)).toHaveTextContent("—");
});
