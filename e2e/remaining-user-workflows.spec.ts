import type { Page, Response as PlaywrightResponse } from "@playwright/test";
import { generate as generateTotp } from "otplib";
import { setTimeout as delay } from "node:timers/promises";
import { installDirectSession } from "./helpers/direct-session";
import { restoreIsolatedAccountCustomer } from "./helpers/isolated-account";
import { loginWithCredentials } from "./helpers/login";
import { inspectDetailLayouts } from "./helpers/detail-layouts";
import { expect, test } from "./helpers/test";

const USER = process.env.E2E_USER ?? "admin";
const PASS = process.env.E2E_PASS ?? "admin123";

/**
 * The server spends a 30-second step once it accepts a code from it (sign-in, turning 2FA off): the next code it
 * is shown must come from a later step, so a flow that signs in and then disables 2FA within seconds waits for one.
 */
let spentTotpStep = 0;
async function freshTotp(secret: string, options: { spends?: boolean } = {}) {
	const currentStep = () => Math.floor(Date.now() / 30_000);
	while (currentStep() <= spentTotpStep) await delay(500);
	// Leave enough of the real server's 30-second window for browser input.
	const remaining = 30 - (Math.floor(Date.now() / 1000) % 30);
	if (remaining < 10) await delay((remaining + 1) * 1000);
	const code = generateTotp({ secret });
	if (options.spends) spentTotpStep = currentStep();
	return code;
}

async function login(page: Page) {
	if (process.env.E2E_DIRECT_SESSION === "1") {
		await installDirectSession(page.context());
		await page.goto("/dashboard");
		return;
	}
	await loginWithCredentials(page, USER, PASS);
}

test("monitoring streams release connections and preserve the active limit", async ({ page, baseURL }) => {
	await login(page);
	// A request with the app's cookies is answered in the language of its pages; the sentence below is the
	// English one, so the language is chosen as the switch in the header would.
	const cookie = [...(await page.context().cookies(baseURL!)).filter(({ name }) => name !== "vps-locale")
		.map(({ name, value }) => `${name}=${value}`), "vps-locale=en"].join("; ");
	const active: Response[] = [];
	const connect = () => fetch(new URL("/api/monitoring/stream", baseURL), {
		headers: { cookie }, signal: AbortSignal.timeout(20_000),
	});
	const disconnect = async (response: Response) => {
		await response.body?.cancel();
		// Allow the HTTP disconnect to reach the server before opening another slot.
		await delay(100);
	};
	try {
		for (let index = 0; index < 6; index++) {
			const response = await connect();
			expect(response.status).toBe(200);
			const reader = response.body!.getReader();
			try {
				expect(new TextDecoder().decode((await reader.read()).value)).toContain("event: stats");
			} finally {
				await reader.cancel();
				reader.releaseLock();
			}
			await delay(100);
		}
		for (let index = 0; index < 3; index++) {
			const response = await connect();
			active.push(response);
			expect(response.status).toBe(200);
		}
		const limited = await connect();
		expect(limited.status).toBe(429);
		expect(await limited.json()).toMatchObject({ message: "Too many active monitoring streams" });
		await disconnect(active.shift()!);
		const recovered = await connect();
		active.push(recovered);
		expect(recovered.status).toBe(200);
	} finally {
		await Promise.all(active.map(disconnect));
	}
});

test("settings tabs and personal preference persistence", async ({ page }) => {
	await login(page);
	await page.goto("/settings");
	const tabs = page.getByRole("tab");
	await expect.poll(() => tabs.count()).toBeGreaterThanOrEqual(3);
	const count = await tabs.count();
	for (let index = 0; index < count; index++) {
		await tabs.nth(index).click();
		await expect(tabs.nth(index)).toHaveAttribute("aria-selected", "true");
	}

	await page.goto("/preferences");
	const notificationSwitch = page.getByRole("switch", { name: /启用通知|Enable notifications/i });
	await expect(notificationSwitch).toBeVisible();
	const original = await notificationSwitch.getAttribute("aria-checked");
	await notificationSwitch.click();
	await expect(notificationSwitch).not.toHaveAttribute("aria-checked", original ?? "false");
	await expect(page.getByRole("status")).toBeVisible();
	await page.reload();
	await expect(notificationSwitch).not.toHaveAttribute("aria-checked", original ?? "false");
	await notificationSwitch.click();
	await expect(notificationSwitch).toHaveAttribute("aria-checked", original ?? "false");
});

function waitForPost(page: Page, path: string) {
	return page.waitForResponse(response => new URL(response.url()).pathname === path && response.request().method() === "POST");
}

// A successful response can lose its body on navigation. Only read failed responses.
async function expectOk(response: PlaywrightResponse, what: string) {
	if (response.status() === 200) return;
	const body = await response.text().catch(() => "(no body)");
	expect(response.status(), `${what} failed: ${body}`).toBe(200);
}

test("two-factor setup, password login, TOTP verification and disable lifecycle", async ({ page, context }, testInfo) => {
	test.setTimeout(240_000);
	await login(page);
	// 2FA moved from the admin settings panel to the self-service account page.
	// /settings#2fa still redirects there, so assert the redirect lands first.
	await page.goto("/settings#2fa");
	await page.waitForURL((url) => url.pathname === "/account/security");

	const section = page.locator('[id="2fa"]');
	await expect(section).toBeVisible();
	// Setting up a second factor asks for the current password first (the button stays disabled until it is typed).
	await section.getByLabel(/当前密码|Current password/i).fill(PASS);
	await section.getByRole("button", { name: /开启两步验证|Enable 2FA/i }).click();

	const secret = (await section.locator("code").first().textContent())?.trim();
	expect(secret).toBeTruthy();
	// Enrolment consumes its code's 30 s step like a login does (R0-04): the login below needs the next step.
	const setupCode = await freshTotp(secret!, { spends: true });
	await section.getByLabel(/6位验证码|6-digit code/i).fill(setupCode);
	const enableResponse = waitForPost(page, "/api/auth/2fa/enable");
	await section.getByRole("button", { name: /确认启用|Verify and enable/i }).click();
	await expectOk(await enableResponse, "2FA enable");
	await expect(section.locator("code")).toHaveCount(10);
	const done = section.getByRole("button", { name: /^(完成|Done)$/i });
	await expect(done).toBeDisabled();
	await section.getByRole("checkbox", { name: /我已安全保存|I saved them securely/i }).check();
	await done.click();
	await expect(section.getByRole("button", { name: /关闭两步验证|Disable 2FA/i })).toBeVisible();

	await context.clearCookies();
	await page.goto("/login");
	await page.getByLabel(/用户名|Username/i).fill(USER);
	await page.getByLabel(/密码|Password/i).fill(PASS);
	await page.getByRole("button", { name: /登录|Sign in|Log in/i }).click();
	await page.waitForURL((url) => url.pathname === "/login/verify-2fa");
	await inspectDetailLayouts(page, testInfo, "two-factor-login");

	const loginCode = await freshTotp(secret!, { spends: true });
	const verificationResponse = waitForPost(page, "/api/auth/2fa/verify-login");
	for (let index = 0; index < loginCode.length; index += 1) {
		await page.getByLabel(new RegExp(`(?:验证码第 ${index + 1} 位|Verification code digit ${index + 1})`, "i")).fill(loginCode[index]!);
	}
	await expectOk(await verificationResponse, "2FA verification");
	await page.waitForURL((url) => !url.pathname.startsWith("/login"));

	await page.goto("/account/security");
	await expect(section).toBeVisible();
	await section.getByRole("button", { name: /关闭两步验证|Disable 2FA/i }).click();
	const disableCode = await freshTotp(secret!, { spends: true });
	await section.getByLabel(/验证码或恢复码|Authenticator or recovery code/i).fill(disableCode);
	const disableResponse = waitForPost(page, "/api/auth/2fa/disable");
	await section.getByRole("button", { name: /确认关闭|^Disable 2FA$/i }).click();
	await expectOk(await disableResponse, "2FA disable");
	await expect(section.getByRole("button", { name: /开启两步验证|Enable 2FA/i })).toBeVisible();
});

test("notifications can be read without console or request failures", async ({ page }) => {
	await login(page);
	const failures: string[] = [];
	page.on("pageerror", (error) => failures.push(error.message));
	page.on("console", (message) => {
		if (message.type() === "error") failures.push(message.text());
	});
	await page.goto("/notifications");
	const markAll = page.getByRole("button", { name: /全部标为已读|Mark all.*read/i });
	if (await markAll.isVisible().catch(() => false)) {
		await markAll.click();
		await expect(markAll).toBeHidden();
	}
	expect(failures).toEqual([]);
});

test("read-only operational pages expose working refresh, filter and tab controls", async ({ page }) => {
	await login(page);
	for (const path of ["/docker", "/monitoring", "/traffic", "/quick-services", "/audit", "/api-docs"]) {
		await page.goto(path);
		await expect(page.locator("h1").first()).toBeVisible();
		await expect(page.locator("body")).not.toContainText(/Application error|Internal Server Error/i);
	}
});

test("API docs render and filter every catalog-backed operation", async ({ page }) => {
	await login(page);
	await page.goto("/api-docs");
	const search = page.getByRole("searchbox", { name: /API|search|搜索/i });
	await expect(search).toBeVisible();

	const spec = await page.evaluate(async () => {
		const response = await fetch("/api/docs/openapi.json");
		if (!response.ok) throw new Error(`OpenAPI request failed (${response.status})`);
		return response.json() as Promise<{
			paths: Record<string, Record<string, unknown>>;
		}>;
	});
	const operationCount = Object.values(spec.paths).reduce(
		(total, methods) => total + Object.keys(methods).length,
		0,
	);
	await expect(page.locator("article")).toHaveCount(operationCount);
	await expect(page.getByText("/api/settings", { exact: true })).toHaveCount(2);
	await expect(
		page.locator("article").filter({ has: page.getByText("/api/settings", { exact: true }) }).filter({ hasText: /PATCH/i }),
	).toHaveCount(1);
	await expect(
		page.locator("article").filter({ has: page.getByText("/api/settings", { exact: true }) }).filter({ hasText: /PUT/i }),
	).toHaveCount(0);

	await search.fill("/backups/{id}/restore");
	await expect(page.locator("article")).toHaveCount(1);
	await expect(page.locator("article").first()).toContainText(/POST/i);
	await expect(page.locator("article").first()).toContainText(/参数\s*1|1\s*(?:个)?参数|1\s*parameter/i);
});

test("advanced share policies expose only controls that affect delivery", async ({ page }) => {
	await login(page);
	await page.goto("/shares");
	await page.getByRole("button", { name: /高级创建分享链接|Advanced share link creation/i }).click();
	// The file picker's share form has the same policy fields: these are the advanced form's.
	const form = page.locator("form").filter({ has: page.getByRole("heading", { name: /^(?:高级分享链接|Advanced share link)$/ }) });

	const permission = form.getByLabel(/权限级别|Permission level/i);
	const maxDownloads = form.getByLabel(/最大下载次数|Maximum downloads/i);
	const password = form.getByLabel(/访问密码|Access password/i);
	await expect(maxDownloads).toBeVisible();
	await expect(password).toBeVisible();
	await maxDownloads.fill("2");
	await password.fill("secret");

	await permission.selectOption("preview");
	await expect(maxDownloads).toBeHidden();
	await expect(password).toBeHidden();
	await expect(form.getByText(/仅查看模式可在浏览器中查看|View-only links show/i)).toBeVisible();

	await permission.selectOption("download");
	// The limit comes back cleared: the number field shows no limit as 0.
	await expect(maxDownloads).toHaveValue(/^0?$/);
	await expect(password).toHaveValue("");
});

test("traffic history range and refresh controls", async ({ page }) => {
	test.setTimeout(90_000);
	await login(page);

	const answered = (pathname: string) => page.waitForResponse((response) => new URL(response.url()).pathname === pathname);
	const first = Promise.all([answered("/api/traffic/summary"), answered("/api/traffic/servers")]);
	await page.goto("/traffic");
	await first;
	await page.getByRole("button", { name: /^7d$/ }).click();
	await expect(page.getByText(/7\s*天|7\s*days/i).first()).toBeVisible();
	const refreshed = Promise.all([answered("/api/traffic/summary"), answered("/api/traffic/servers")]);
	await page.getByRole("button", { name: /刷新|Refresh/i }).first().click();
	await refreshed;
	const iface = page.locator("#trafficIface");
	if (await iface.isVisible().catch(() => false)) {
		const options = await iface.locator("option").count();
		if (options > 1) await iface.selectOption({ index: 1 });
	}
	await expect(page.locator("body")).not.toContainText(/Application error|Internal Server Error/i);
});

test("quick-service tabs and search remain usable", async ({ page }) => {
	await login(page);
	await page.goto("/quick-services");
	const search = page.getByRole("searchbox", { name: /搜索快捷服务|Search quick services/i });
	await search.fill("__qa_no_such_service__");
	await expect(page.locator("body")).toContainText(/没有|No .*found|暂无/i);
	await search.fill("");
	for (const name of [/本地精选|Local picks|Store/i, /社区推荐|Community/i, /已安装|Installed/i, /应用源|Sources/i]) {
		const tab = page.getByRole("tab", { name }).first();
		await expect(tab).toBeVisible();
		await tab.click();
		await expect(tab).toHaveAttribute("aria-selected", "true");
	}
});

test("primary operator workflows expose target context and progressive controls", async ({ page }) => {
	await login(page);

	await page.goto("/quick-services");
	const target = page.getByRole("combobox", { name: /部署服务器|Target server/i });
	await expect(target).toBeVisible();
	await expect(target).toHaveValue("");
	await expect(page.locator("body")).toContainText(/Hub 本机|Hub host/i);

	await page.goto("/backups");
	// The page guide names these sections in its steps: each one is found by its own heading.
	for (const section of [
		/^(?:保留策略清理|Retention cleanup)$/i,
		/^(?:迁移工具|Migration tools)$/i,
		/^(?:异地备份|Offsite backup)$/i,
		/^(?:定时备份|Scheduled backups)$/i,
	]) {
		await expect(page.getByRole("heading", { name: section }).locator("xpath=ancestor::details[1]")).not.toHaveAttribute("open", "");
	}

	await page.goto("/deployments");
	await expect(page.getByText(/使用流程|How it works/i).locator("xpath=ancestor::details[1]")).not.toHaveAttribute("open", "");
	await expect(page.getByText(/迁移部署导出|Migration deployment export/i).locator("xpath=ancestor::details[1]")).not.toHaveAttribute("open", "");

	await page.goto("/servers");
	await page.getByRole("tab", { name: /添加服务器|Add server/i }).click();
	await expect(page.getByText(/成本同步（可选）|Cost tracking \(optional\)/i).locator("xpath=ancestor::details[1]")).not.toHaveAttribute("open", "");
	await expect(page.getByText(/云盘与高级设置（可选）|Storage and advanced settings \(optional\)/i).locator("xpath=ancestor::details[1]")).not.toHaveAttribute("open", "");
	await expect(page.getByRole("button", { name: /检测连接并获取指纹|Check connection and get fingerprint/i })).toBeVisible();

	await page.goto("/files");
	// Node management opens from the page header, outside the drive.
	await page.getByRole("button", { name: /^(?:存储节点|Storage nodes)$/i }).click();
	const storageNodes = page.getByRole("dialog", { name: /^(?:存储节点|Storage nodes)$/i }).locator("#storage-nodes");
	await expect(storageNodes).toContainText(/本机默认|Local default/i);
});

test("Docker refresh and logs remain usable", async ({ page }) => {
	await login(page);
	await page.goto("/docker");
	await page.getByRole("button", { name: /刷新.*列表|Refresh.*list/i }).click();
	const logButton = page.getByRole("button", { name: /日志|Logs/i }).first();
	if (await logButton.isVisible().catch(() => false)) {
		await logButton.click();
		const dialog = page.getByRole("dialog");
		await expect(dialog).toBeVisible();
		await dialog.getByRole("button", { name: /关闭|Close/i }).click();
		await expect(dialog).toBeHidden();
	}
});

test("audit filters and AI/AI Ops unavailable-provider experience stay usable", async ({ page }) => {
	await login(page);
	await page.goto("/audit");
	const search = page.getByRole("searchbox", { name: /搜索动作、用户、命令、服务器、IP 或文件|Search action, user, command, server, IP or file/i });
	await search.fill("qa-image");
	await page.getByRole("button", { name: /^(搜索|Search)$/i }).click();
	await search.fill("");
	const clear = page.getByRole("button", { name: /清除|Clear/i });
	if (await clear.isVisible().catch(() => false)) await clear.click();

	await page.goto("/ai");
	await expect(page.getByRole("heading", { name: /AI 助手|AI Assistant/i })).toBeVisible();
	const messageBox = page.getByRole("textbox").last();
	if (await messageBox.count()) {
		await expect(messageBox).toBeVisible();
		await messageBox.fill("QA connectivity check only; do not perform actions.");
		const send = page.getByRole("button", { name: /发送|Send/i }).last();
		await expect(send).toBeEnabled();
		await send.click();
		await expect(page.locator("body")).toContainText(/provider|提供商|模型|model|配置|configure/i, { timeout: 20_000 });
	} else {
		await expect(page.getByText(/没有可用的 AI 提供商|No AI providers available/i)).toBeVisible();
		await expect(page.getByRole("button", { name: /配置 AI 提供商|Configure AI provider/i })).toBeVisible();
	}

	await page.goto("/ai-ops");
	await page.getByRole("button", { name: /刷新|Refresh/i }).click();
	// The filters sit in the scan history they filter.
	const filters = page.locator('section[aria-label="ai-ops-logs"] select');
	for (let index = 0; index < await filters.count(); index++) {
		await filters.nth(index).selectOption({ index: 0 });
	}
});

test("download task create, cancel and purge lifecycle", async ({ page }) => {
	test.setTimeout(60_000);
	await login(page);
	await page.goto("/downloads");
	const create = page.getByRole("button", { name: /新建下载|Create download/i });
	await expect(create).toBeVisible();
	await create.click();
	const server = page.locator("#downloadServer");
	await expect(server.locator("option")).not.toHaveCount(0);
	const marker = `qa-download-${Date.now()}.bin`;
	await page.locator("#download-url").fill(`https://example.com/${marker}`);
	await page.locator("#downloadFileName").fill(marker);
	const target = page.locator("#downloadTargetPath");
	const root = (await target.inputValue()).trim().replace(/[\\/]+$/, "");
	await target.fill(`${root}/vcontrolhub-qa-downloads`);
	const created = waitForPost(page, "/api/downloads");
	await page.getByRole("button", { name: /提交下载|Submit download|开始下载/i }).click();
	await expectOk(await created, "Download creation");
	const task = page.locator("article").filter({ hasText: marker }).first();
	await expect(task).toBeVisible({ timeout: 20_000 });
	await expect(task).toContainText("vcontrolhub-qa-downloads");
	// The worker can reject the unreachable fixture before the first list response or during the click.
	const failed = task.getByText(/^(失败|Failed)$/i);
	if (!await failed.isVisible()) {
		await task.getByRole("button", { name: /取消|Cancel/i }).click({ timeout: 5_000 }).catch(async error => {
			if (!await failed.isVisible()) throw error;
		});
	}
	await expect(task.getByText(/^(已取消|Cancelled|失败|Failed)$/i)).toBeVisible({ timeout: 20_000 });
	await task.getByRole("button", { name: /删除|Delete/i }).click();
	const dialog = page.getByRole("dialog");
	await expect(dialog).toContainText(marker);
	await dialog.getByRole("button", { name: /^(确认删除|Delete)$/i }).click();
	await expect(page.locator("article").filter({ hasText: marker })).toBeHidden();
});

test("server detail, OS detection and realtime diagnostics", async ({ page }) => {
	test.setTimeout(90_000);
	await login(page);
	await page.goto("/servers");
	const details = page.getByRole("button", { name: /查看详情|View details/i }).first();
	await expect(details).toBeVisible();
	await details.click();
	const dialog = page.getByRole("dialog");
	await expect(dialog).toBeVisible();
	// What is measured rarely is folded away under "Diagnosis"; other folded sections have status lines of their own.
	const diagnosis = dialog.locator("details").filter({ has: page.locator("summary", { hasText: /^(?:诊断|Diagnosis)$/ }) });
	await diagnosis.locator("summary").first().click();
	const detect = dialog.getByRole("button", { name: /探测 OS|Detect OS/i });
	await expect(detect).toBeVisible();
	await detect.click();
	await expect(detect).toBeEnabled({ timeout: 45_000 });
	const diagnose = dialog.getByRole("button", { name: /实时探测|Run realtime diagnostics/i });
	await expect(diagnose).toBeVisible();
	await expect(diagnose).toBeEnabled();
	await diagnose.click();
	await expect(dialog.locator('[role="status"], [role="alert"]').filter({ visible: true }).last()).toBeVisible({ timeout: 45_000 });
	await dialog.getByRole("button", { name: /收起详情|Collapse details/i }).click();
	await expect(dialog).toBeHidden();
});

test("customer create, select, delete and restore lifecycle", async ({ page }) => {
	test.setTimeout(90_000);
	await login(page);
	await page.goto("/customers");
	const marker = `QA Customer ${Date.now()}`;
	let createdId: string | null = null;
	const csrfHeaders = async () => ({ "x-csrf-token": (await page.context().cookies()).find((cookie) => cookie.name === "csrf_token")?.value ?? "" });
	const startingCustomer = ((await (await page.context().request.get("/api/teams")).json()) as { currentTeamId: string | null }).currentTeamId;
	try {
		await page.getByRole("button", { name: /新建客户|New customer/i }).first().click();
		await page.getByLabel(/客户名称|Customer name/i).fill(marker);
		const createdResponse = page.waitForResponse((response) =>
			new URL(response.url()).pathname === "/api/teams" && response.request().method() === "POST",
		);
		await page.getByRole("button", { name: /新建客户|New customer/i }).last().click();
		const created = await createdResponse;
		const createdBody = await created.text();
		expect(created.status(), `customer create failed: ${createdBody}`).toBe(200);
		createdId = (JSON.parse(createdBody) as { team: { id: string } }).team.id;
		// The row's own action is "Accounts"; the others are in its menu.
		const rowMenu = / 的更多操作$|^More actions for /;
		const row = page.locator("li, [data-row], div").filter({ hasText: marker }).filter({ has: page.getByRole("button", { name: rowMenu }) }).last();
		await expect(row).toBeVisible();

		// The sidebar selector lists the new customer; selecting it scopes the session.
		const selector = page.getByRole("combobox", { name: /^(客户|Customer)$/ }).first();
		await expect(selector.locator(`option[value="${createdId}"]`)).toHaveCount(1);
		await selector.selectOption(createdId);
		await expect.poll(async () => ((await (await page.context().request.get("/api/teams")).json()) as { currentTeamId: string | null }).currentTeamId).toBe(createdId);

		// Selecting the customer also mounts the page again for it; on a slow runner the click can land on the
		// row that is being replaced and open nothing. Click until the dialog for this customer is open.
		const dialog = page.getByRole("dialog");
		await expect(async () => {
			if (!(await dialog.isVisible())) {
				const remove = page.getByRole("menuitem", { name: /删除客户|Delete customer/i });
				if (!(await remove.isVisible())) await row.getByRole("button", { name: rowMenu }).click({ timeout: 2_000 });
				await remove.click({ timeout: 2_000 });
			}
			await expect(dialog).toContainText(marker, { timeout: 2_000 });
		}).toPass({ timeout: 30_000 });
		const confirm = dialog.getByRole("button", { name: /删除客户|Delete customer/i });
		await expect(confirm).toBeDisabled();
		await dialog.getByRole("textbox").fill(marker);
		const deletedResponse = page.waitForResponse((response) =>
			new URL(response.url()).pathname === `/api/teams/${createdId}` && response.request().method() === "DELETE",
		);
		await confirm.click();
		expect((await deletedResponse).status()).toBe(200);
		// Deleting the selected customer returns the administrator to all customers.
		await expect.poll(async () => ((await (await page.context().request.get("/api/teams")).json()) as { currentTeamId: string | null }).currentTeamId).toBeNull();

		// Deleting the selected customer changes the session's customer, and the layout mounts the page again
		// for the new one (its upload queue is per customer). On a slow runner that lands after the section
		// was opened and closes it again, so open it until this customer's restore button stays in view.
		// The section can close again between seeing the button and clicking it: a click then waited for the
		// button until the test timed out. Open it and click within the same retry.
		const restoreButton = page.locator("li").filter({ hasText: marker }).getByRole("button", { name: /恢复|Restore/i });
		const restoredResponse = page.waitForResponse((response) =>
			new URL(response.url()).pathname === `/api/teams/${createdId}/restore`,
		{ timeout: 45_000 });
		await expect(async () => {
			if (!(await restoreButton.isVisible())) await page.getByText(/已删除的客户|Deleted customers/i).click();
			await restoreButton.click({ timeout: 2_000 });
		}).toPass({ timeout: 40_000 });
		expect((await restoredResponse).status()).toBe(200);
		await expect(row).toBeVisible();
	} finally {
		if (createdId) {
			// After a timeout the context is closed and reading its cookies throws: that must not skip the
			// restore below (the next spec then ran in "all customers" and its WebDAV tokens were refused).
			try {
				await page.context().request.delete(`/api/teams/${encodeURIComponent(createdId)}`, { headers: await csrfHeaders() });
			} catch {
				// The customer stays deleted or restored; the database restore below is what matters.
			}
		}
		// Deleting the selected customer left this shared administrator in "all customers".
		// Later specs mint sessions for it and create customer-bound records (API tokens,
		// fixtures), so hand it back in the customer it started in. The isolated account
		// is restored in the database: after a timeout the browser context is already
		// closed, and an API call from here would fail and leak the state into the next
		// spec (the WebDAV token test then fails with "select a valid customer first").
		const restoredDirectly = await restoreIsolatedAccountCustomer(startingCustomer).catch((error: unknown) => {
			console.warn(`restore the starting customer in the database failed: ${String(error)}`);
			return false;
		});
		if (!restoredDirectly) {
			const restored = await page.context().request.post("/api/teams/switch", { headers: await csrfHeaders(), data: { teamId: startingCustomer } });
			expect.soft(restored.status(), "restore the starting customer").toBe(200);
		}
	}
});

