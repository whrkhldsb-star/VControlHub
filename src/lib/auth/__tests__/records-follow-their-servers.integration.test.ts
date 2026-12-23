// @vitest-environment node
import { randomUUID } from "node:crypto";
import { afterAll, beforeAll, describe, expect, it } from "vitest";
import { submitPersonCommand } from "@/lib/command/person-submission";
import { prisma } from "@/lib/db";
import { createDeploymentRunFromTemplate } from "@/lib/deployment/service";
import { createPlaybook } from "@/lib/playbook/service";
import { createScheduledTask } from "@/lib/scheduled-task/service";
import { fileServiceAction } from "@/lib/server-services";
import { assertDisposableTestDatabase } from "@/test/assert-test-db";

/**
 * "Select a customer first" answered every record an administrator filed from the view of all customers, although the
 * servers it was about belonged to one: a service could not be restarted from its server's own page.
 */
describe.skipIf(process.env.RUN_DATABASE_INTEGRATION_TESTS !== "1")("records about servers, filed while looking at all customers", () => {
	const id = randomUUID();
	const own = `${id}-own`;
	const other = `${id}-other`;
	const web = `${id}-web`;
	const db = `${id}-db`;
	const foreign = `${id}-foreign`;
	const session = { userId: id, username: id, displayName: id, roles: ["admin" as const], currentTeamId: null, mustChangePassword: false };
	const command = { title: "t", command: "uptime" };
	const plan = { name: id, cronExpression: "0 2 * * *", command: "uptime", approvalRequired: true };

	beforeAll(async () => {
		assertDisposableTestDatabase();
		for (const team of [own, other]) await prisma.team.create({ data: { id: team, name: team, slug: team } });
		await prisma.user.create({ data: { id, username: id, passwordHash: "fixture" } });
		const agent = { host: "fixture.invalid", username: "root", managementMode: "AGENT" as const, onboardingStatus: "READY" as const, agentLastSeenAt: new Date(), operatingSystem: "LINUX" as const };
		for (const [server, teamId] of [[web, own], [db, own], [foreign, other]] as const) await prisma.server.create({ data: { ...agent, id: server, name: server, teamId } });
	});
	afterAll(async () => {
		await prisma.deploymentSnapshot.deleteMany({ where: { createdBy: id } });
		await prisma.deploymentRun.deleteMany({ where: { createdBy: id } });
		await prisma.commandRequest.deleteMany({ where: { requesterId: id } });
		await prisma.commandTemplate.deleteMany({ where: { name: id } });
		await prisma.scheduledTask.deleteMany({ where: { teamId: { in: [own, other] } } });
		await prisma.playbook.deleteMany({ where: { teamId: { in: [own, other] } } });
		await prisma.auditLog.deleteMany({ where: { actorId: id } });
		await prisma.server.deleteMany({ where: { teamId: { in: [own, other] } } });
		await prisma.user.deleteMany({ where: { id } });
		await prisma.team.deleteMany({ where: { id: { in: [own, other] } } });
	});

	it("puts a command and a service's restart under the servers' customer, with their audit entries", async () => {
		await expect(submitPersonCommand(session, { ...command, serverIds: [web, db] })).resolves.toMatchObject({ teamId: own });
		const { commandId } = await fileServiceAction(session, web, { action: "restart", name: "nginx.service" });
		await expect(prisma.commandRequest.findUniqueOrThrow({ where: { id: commandId } })).resolves.toMatchObject({ teamId: own, command: expect.stringContaining("nginx.service") });
		const records = await prisma.auditLog.findMany({ where: { actorId: id, action: "command.submit" }, select: { teamId: true } });
		expect(records).toEqual([{ teamId: own }, { teamId: own }]);
	});

	it("puts a deployment, a schedule and a playbook there too", async () => {
		const template = await prisma.commandTemplate.create({ data: { name: id, command: "uptime", variables: [], tags: [], createdById: id, teamId: own } });
		await expect(createDeploymentRunFromTemplate({ templateId: template.id, serverIds: [web], variables: {}, requesterId: id }, session)).resolves.toMatchObject({ teamId: own });
		await expect(createScheduledTask({ ...plan, serverIds: [web, db] }, session)).resolves.toMatchObject({ teamId: own });
		const steps = [{ id: "s1", type: "run_command" as const, name: "s1", config: { serverIds: [db], command: "uptime" } }];
		const playbook = await createPlaybook({ name: id, triggerType: "manual", triggerConfig: {}, steps } as never, id, session);
		await expect(prisma.playbook.findUniqueOrThrow({ where: { id: playbook.id } })).resolves.toMatchObject({ teamId: own });
	});

	it("still asks for the choice when the servers belong to several customers", async () => {
		await expect(submitPersonCommand(session, { ...command, serverIds: [web, foreign] })).rejects.toMatchObject({ code: "FORBIDDEN" });
		await expect(createScheduledTask({ ...plan, serverIds: [web, foreign] }, session)).rejects.toMatchObject({ code: "FORBIDDEN" });
	});
});
