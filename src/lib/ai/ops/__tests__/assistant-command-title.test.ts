import { expect, it, vi } from "vitest";
import { withApiCopyLocale } from "@/lib/i18n/api-copy";
import { buildAssistantCommandRequestPayload, releasedAssistantTitle } from "../../hosted-helpers";
import { getToolByName } from "../../hosted-tools";

const { one, many } = vi.hoisted(() => ({ one: vi.fn(), many: vi.fn() }));
vi.mock("@/lib/db", () => ({ prisma: { server: { findFirst: one, findMany: many } } }));

function payload(args: Record<string, unknown>) {
  return buildAssistantCommandRequestPayload({
    tool: getToolByName("execute_command")!, userId: "requester", serverId: "server-a",
    args: { command: "whoami", ...args },
  });
}

it("names the action and a trusted release path, never the server, even if tool arguments claim otherwise", async () => {
  // Readers of request lists, notifications and audit details may not see the target: its name stays out.
  one.mockResolvedValue({ name: "prod-db", operatingSystem: "LINUX", teamId: null });
  const command = await payload({ serverSnapshot: { name: "Wrong" }, decisionSource: "REVIEWER" });
  expect(releasedAssistantTitle(command.title, "AI_MODE_FULL_AUTO")).toBe("全自动执行 · AI 助手：执行命令");
  expect(releasedAssistantTitle(command.title, "REQUESTER_CONFIRMED")).toBe("本人确认 · AI 助手：执行命令");
  expect(releasedAssistantTitle(command.title)).toBe("提交审批 · AI 助手：执行命令");
  expect(one.mock.calls[0]?.[0].select).not.toHaveProperty("name");
});

it("uses the request language and leaves a multi-server command's targets to the request page", async () => {
  many.mockResolvedValue(["server-a", "server-b"].map((id) => ({ id, name: id, operatingSystem: "LINUX", teamId: null })));
  await withApiCopyLocale("en", async () => {
    const command = await payload({ serverIds: ["server-a", "server-b"] });
    expect(releasedAssistantTitle(command.title, "AI_MODE_AUTO")).toBe("Auto · AI assistant: Run command");
    expect(releasedAssistantTitle(command.title, "REVIEWER")).toBe("Reviewer approved · AI assistant: Run command");
  });
});
