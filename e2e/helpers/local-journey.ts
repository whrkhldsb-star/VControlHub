import { randomUUID } from "node:crypto";
import { mkdir, rm } from "node:fs/promises";
import { test as base, expect, type Browser, type BrowserContext, type Page } from "@playwright/test";
import { hashPassword } from "../../src/lib/auth/password";
import { prisma } from "../../src/lib/db";
import { installDirectSession } from "./direct-session";
import { childPath, privateRoots } from "./test-database";

export { expect, prisma };
type Roots = Awaited<ReturnType<typeof privateRoots>>;
type Cleanup = () => Promise<unknown>;

/** A click on the server's markup is lost until React has taken it over, so a page counts as open only then. */
async function hydrated(page: Page) {
	await page.waitForFunction(() => {
		const controls = [...document.querySelectorAll("main button, main input, main select, main a")];
		return controls.length > 0 && controls.every(control => Object.keys(control).some(key => key.startsWith("__reactProps$")));
	}, undefined, { timeout: 10_000 }).catch(() => undefined);
}

export class LocalJourney {
	readonly key = `lab-${randomUUID()}`;
	private readonly cleanups: Cleanup[] = [];
	private readonly contexts: BrowserContext[] = [];
	private readonly errors: string[] = [];
	constructor(readonly roots: Roots, readonly browser: Browser, readonly baseURL: string, readonly phone: boolean) {}
	defer(clean: Cleanup) { this.cleanups.push(clean); }
	async team(label: string) {
		const id = `${this.key}-${label}`;
		await prisma.team.create({ data: { id, name: id, slug: id } });
		this.defer(() => prisma.team.deleteMany({ where: { id } }));
		return id;
	}
	async actor(teamId: string, role: "admin" | "operator" | "viewer" | string[], password?: string) {
		const id = `lab-${randomUUID()}`;
		let template = `identity:${role}`;
		if (Array.isArray(role)) {
			template = id;
			await prisma.identityTemplate.create({ data: { id, name: id, permissions: role } });
			this.defer(() => prisma.identityTemplate.deleteMany({ where: { id } }));
		}
		await prisma.user.create({ data: { id, username: id, passwordHash: password ? await hashPassword(password) : "no-password-login", currentTeamId: teamId, mustChangePassword: false, status: "ACTIVE",
			...(role === "admin" ? { roles: { create: { role: { connect: { key: "admin" } } } } } : { teamMembership: { create: { teamId, identityTemplateId: template } } }) } });
		this.defer(async () => {
			await prisma.job.deleteMany({ where: { createdBy: id } });
			await prisma.auditLog.deleteMany({ where: { actorId: id } });
			await prisma.user.deleteMany({ where: { id } });
		});
		return id;
	}
	async storage(teamId: string) {
		const id = `lab-${randomUUID()}`, root = childPath(this.roots.storage, id);
		await mkdir(root);
		this.defer(async () => { await rm(root, { recursive: true, force: true }); await rm(childPath(this.roots.versions, id), { recursive: true, force: true }); });
		await prisma.storageNode.create({ data: { id, name: id, teamId, driver: "LOCAL", basePath: root } });
		this.defer(async () => {
			await prisma.mediaItem.deleteMany({ where: { storageNodeId: id } });
			await prisma.shareLink.deleteMany({ where: { storageNodeId: id } });
			await prisma.storageNode.deleteMany({ where: { id } });
		});
		return { id, root };
	}
	async server(teamId: string, enabled = false) {
		const id = `lab-${randomUUID()}`;
		// A closed loopback endpoint: no install or rollback can reach an external machine.
		await prisma.server.create({ data: { id, name: id, teamId, host: "127.0.0.1", port: 1, username: "fixture", connectionType: "PASSWORD", enabled } });
		this.defer(() => prisma.server.deleteMany({ where: { id } }));
		return id;
	}
	async context(user?: string) {
		const context = await this.browser.newContext({ baseURL: this.baseURL, storageState: { cookies: [], origins: [] },
			viewport: this.phone ? { width: 390, height: 844 } : { width: 1440, height: 900 }, isMobile: this.phone, hasTouch: this.phone,
			locale: "en-US", timezoneId: "UTC", reducedMotion: "reduce" });
		this.contexts.push(context);
		expect(await context.cookies()).toEqual([]);
		context.on("page", page => {
			for (const open of ["goto", "reload"] as const) {
				const navigate = page[open].bind(page) as (...args: unknown[]) => ReturnType<Page["goto"]>;
				page[open] = async (...args: unknown[]) => { const response = await navigate(...args); await hydrated(page); return response; };
			}
			page.on("pageerror", e => this.errors.push(e.message));
			page.on("response", r => { if (r.status() >= 500 && r.url().startsWith(this.baseURL + "/")) this.errors.push(`${r.request().method()} ${new URL(r.url()).pathname} ${r.status()}`); });
		});
		if (user) {
			await installDirectSession(context, { username: user });
			await context.addCookies([{ name: "vps-locale", value: "en", url: this.baseURL }, { name: "vps-theme", value: this.phone ? "dark" : "light", url: this.baseURL }]);
		}
		return context;
	}
	async page(context: BrowserContext, route: string) {
		const page = await context.newPage();
		await page.goto(route);
		expect(await page.evaluate(() => [innerWidth, innerHeight])).toEqual(this.phone ? [390, 844] : [1440, 900]);
		return page;
	}
	async close() {
		const failures: unknown[] = [];
		for (const action of [...this.contexts.map(c => () => c.close()), ...this.cleanups.reverse()]) {
			try { await action(); } catch (err) { failures.push(err); }
		}
		if (failures.length) throw new AggregateError(failures, "Owned fixture cleanup failed");
		expect(this.errors, "uncaught browser errors or unexpected server errors").toEqual([]);
	}
}

export const test = base.extend<{ lab: LocalJourney }>({
	lab: async ({ browser, baseURL }, runTest) => {
		const lab = new LocalJourney(await privateRoots(), browser, baseURL!, process.env.E2E_VIEW === "phone");
		try { await runTest(lab); } finally { await lab.close(); }
	},
});

export async function csrf(context: BrowserContext) {
	const token = (await context.cookies()).find(c => c.name === "csrf_token")?.value;
	if (!token) throw Error("Missing operator CSRF cookie");
	return { "x-csrf-token": token };
}
export function responseFor(page: Page, path: string, method: string) {
	return page.waitForResponse(r => new URL(r.url()).pathname === path && r.request().method() === method);
}
export async function switchCustomer(page: Page, team: string | null) {
	const select = page.getByRole("combobox", { name: /^(Customer|客户)$/i }).filter({ visible: true });
	if (page.viewportSize()!.width < 768 && !await select.count()) await page.getByRole("button", { name: /Open navigation menu|打开导航菜单/i }).filter({ visible: true }).click();
	const response = responseFor(page, "/api/teams/switch", "POST");
	await select.selectOption(team ?? "");
	expect((await response).status()).toBe(200);
	await expect(select).toHaveValue(team ?? "");
}
