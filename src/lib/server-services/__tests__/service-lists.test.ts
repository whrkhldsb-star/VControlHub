import { describe, expect, it, vi } from "vitest";
import type { ManagedService } from "../types";

vi.mock("@/lib/db", () => ({ prisma: {} }));

const { countServiceGroups, inServiceGroup, serviceMatchesQuery } = await import("../availability");
const { newestLogLines } = await import("../overview");

const service = (name: string, overrides: Partial<ManagedService> = {}): ManagedService => ({
  name, description: "", state: "running", startup: "boot", delayed: false, since: null, attention: null, exitCode: null, result: null,
  platformOwn: false, actions: ["restart", "stop"], ...overrides,
});

describe("the services page's lists, as the page and an AI count them", () => {
  const services = [
    service("nginx.service", { description: "A high performance web server" }),
    service("php-fpm.service", { state: "failed", attention: "failed" }),
    service("app.service", { state: "restarting", attention: "restart_loop" }),
    service("fsck.service", { state: "exited" }),
    service("rsync.service", { state: "stopped", startup: "manual" }),
  ];
  const watched = new Map([["nginx.service", { down: false }], ["rsync.service", { down: false }]]);

  it("counts each list: a oneshot unit that ran is not running, a restart loop is", () => {
    expect(countServiceGroups(services, watched)).toEqual({ attention: 2, running: 2, watched: 2, all: 5 });
    // A stopped service is no fault, unless it is one to be told about.
    expect(countServiceGroups(services, new Map([["rsync.service", { down: true }]]))).toMatchObject({ attention: 3, watched: 1 });
    expect(inServiceGroup("running", services[3]!, watched)).toBe(false);
    expect(inServiceGroup("running", services[2]!, watched)).toBe(true);
  });

  it("searches the name and the description in any case", () => {
    expect(services.filter((entry) => serviceMatchesQuery(entry, "WEB SERVER")).map((entry) => entry.name)).toEqual(["nginx.service"]);
    expect(services.filter((entry) => serviceMatchesQuery(entry, "  "))).toHaveLength(5);
  });
});

describe("the newest lines of a service's log", () => {
  it("keeps the end of a journal and the start of each Windows part", () => {
    expect(newestLogLines("systemd", "a\nb\nc", 2)).toEqual({ text: "b\nc", cut: true });
    expect(newestLogLines("systemd", "a\nb", 2)).toEqual({ text: "a\nb", cut: false });
    const windows = "== System / Service Control Manager ==\nnew\nold\n== Application / W3SVC ==\nnew2";
    expect(newestLogLines("windows", windows, 1)).toEqual({ text: "== System / Service Control Manager ==\nnew\n== Application / W3SVC ==\nnew2", cut: true });
    expect(newestLogLines("windows", windows, 5)).toEqual({ text: windows, cut: false });
  });
});
