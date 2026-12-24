// @vitest-environment node
import { randomUUID } from "node:crypto";
import { beforeAll, describe, expect, it } from "vitest";
import { prisma } from "@/lib/db";
import { getTicketTimeline } from "../timeline";
import { assertDisposableTestDatabase } from "@/test/assert-test-db";

describe.skipIf(process.env.RUN_DATABASE_INTEGRATION_TESTS !== "1")("what a ticket's timeline shows of a linked command's output (PostgreSQL)", () => {
  const id = "ticket-output-" + randomUUID();
  const session = { userId: id, currentTeamId: id, roles: [], permissions: ["ticket:read" as const, "command:read" as const, "server:read" as const] };

  beforeAll(async () => {
    assertDisposableTestDatabase();
    await prisma.team.create({ data: { id, slug: id, name: id } });
    await prisma.user.create({ data: { id, username: id, passwordHash: "unused" } });
    await prisma.server.createMany({ data: ["failed", "running"].map((key) => ({ id: `${id}-${key}`, name: key, host: "host.invalid", teamId: id, username: "test" })) });
  });

  it("shows the masked end of each target's output, where its error is", async () => {
    // Stored unmasked, as when masking at rest is off or the row is older than that setting.
    const noise = "unpacking layer\n".repeat(400);
    const cmd = await prisma.commandRequest.create({ data: {
      teamId: id, requesterId: id, initiatedByType: "USER", origin: "USER_UI", title: "deploy", command: "./deploy.sh",
      targets: { create: [
        { serverId: `${id}-failed`, status: "FAILED", exitCode: 1, stderr: `PASSWORD=hunter2-first\n${noise}PASSWORD=hunter2-last\nERROR: disk full` },
        { serverId: `${id}-running`, status: "RUNNING", stdout: `API_KEY=sk-first-key\n${noise}step 3 of 3` },
      ] },
    } });
    const ticket = await prisma.ticket.create({ data: { teamId: id, createdBy: id, title: "deploy failed", description: "", relatedCommandId: cmd.id } });

    const targets = (await getTicketTimeline(ticket.id, session)).events.filter((event) => event.type === "command.target");
    const detail = (server: string) => targets.find((event) => event.meta?.serverName === server)?.detail ?? "";

    expect(detail("failed")).toMatch(/^exit=1 · [\s\S]*ERROR: disk full$/);
    expect(detail("failed")).not.toContain("hunter2");
    expect(detail("failed").length).toBeLessThanOrEqual("exit=1 · ".length + 200);
    expect(detail("running")).toMatch(/step 3 of 3$/);
    expect(detail("running")).not.toContain("sk-first-key");
  });
});
