import { describe, expect, it } from "vitest";

import { buildCommand } from "../hosted-command-builder";
import { getOpenAIToolsFormat, HOSTED_TOOLS } from "../hosted-tools";

describe("AI hosted file and Docker tools", () => {
  it("registers all cross-module read tools", () => {
    const types = new Set(HOSTED_TOOLS.map((tool) => tool.actionType));
    for (const type of ["list_files", "search_files", "read_file", "get_docker_logs"]) {
      expect(types.has(type as never)).toBe(true);
    }
  });

  it("separates read-only schedule listing from confirmed schedule changes", () => {
    const listTool = HOSTED_TOOLS.find(
      (tool) => tool.name === "list_scheduled_tasks",
    );
    const manageTool = HOSTED_TOOLS.find((tool) => tool.name === "manage_cron");

    expect(listTool).toMatchObject({
      actionType: "list_scheduled_tasks",
      riskLevel: "low",
      kind: "read",
    });
    expect(manageTool).toMatchObject({
      actionType: "manage_cron",
      riskLevel: "medium",
      kind: "always_confirm",
    });
    expect(
      (manageTool?.parameters.properties as { action?: { enum?: string[] } })
        .action?.enum,
    ).toEqual(["pause", "resume"]);
  });

  it("links command templates to confirmed generic automation proposals", () => {
    expect(HOSTED_TOOLS.find((tool) => tool.name === "list_command_templates")).toMatchObject({
      actionType: "list_command_templates",
      kind: "read",
    });
    expect(HOSTED_TOOLS.find((tool) => tool.name === "create_automation_task")).toMatchObject({
      actionType: "create_automation_task",
      // A floor: the card's risk is derived from the command it would run.
      riskLevel: "medium",
      kind: "always_confirm",
    });
  });

  it("removes direct mutation tools in plan-only mode", () => {
    const tools = getOpenAIToolsFormat("PLAN_ONLY");
    const actions = (name: string) => tools.find((tool) => tool.function.name === name)?.function.parameters;
    expect(actions("commands")).toMatchObject({ properties: { action: { enum: ["result", "templates"] } } });
    expect(actions("services")).toMatchObject({ properties: { action: { enum: ["status", "list", "log"] } } });
    expect(actions("automation")).toMatchObject({ properties: { action: { enum: ["schedules", "create"] } } });
    expect(actions("config")).toBeUndefined();
  });

  it("builds safe file listing and search commands", () => {
    expect(buildCommand("list_files", { path: "/var/log" })).toContain("'/var/log' directory");
    // A checked directory, then the walker that prunes protected trees and checks each file before reading it.
    expect(buildCommand("search_files", { path: "/var/log", query: "error", filePattern: "*.log" })).toContain("'/var/log' tree python3 -I -c ");
    expect(buildCommand("read_file", { filePath: "/etc/hosts", tail: 20 })).toMatch(/'\/etc\/hosts' file python3 -I -c [\s\S]* 1 1000 20 12000$/);
  });

  it("rejects traversal, unsafe patterns, and unsafe container identifiers", () => {
    expect(buildCommand("list_files", { path: "/var/../etc" })).toBeNull();
    expect(buildCommand("search_files", { path: "/var/log", query: "x\nrm", filePattern: "*.log" })).toBeNull();
    expect(buildCommand("search_files", { path: "/var/log", query: "x", filePattern: "*.log;rm" })).toBeNull();
    expect(buildCommand("get_docker_logs", { containerId: "x;rm", tail: 20 })).toBeNull();
  });

  it("caps tail values", () => {
    expect(buildCommand("read_file", { filePath: "/etc/hosts", tail: 1001 })).toBeNull();
    expect(buildCommand("get_docker_logs", { containerId: "web-1", tail: 100 })).toContain("docker logs --tail 100");
  });
});
