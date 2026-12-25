import type { Locator, Page } from "@playwright/test";
import { installDirectSession } from "./helpers/direct-session";
import { fixtureNames } from "./helpers/isolated-account";
import { loginWithCredentials } from "./helpers/login";
import { expect, test } from "./helpers/test";

const USER = process.env.E2E_USER ?? "admin";
const PASS = process.env.E2E_PASS ?? "admin123";
const marker = `E2E-${Date.now()}`;

async function login(page: Page) {
  if (process.env.E2E_DIRECT_SESSION === "1") {
    await installDirectSession(page.context());
    await page.goto("/dashboard");
    return;
  }
  await loginWithCredentials(page, USER, PASS);
}

test.beforeEach(async ({ page }) => login(page));

/**
 * Confirm in a dialog and wait for it to go. A confirmation stays open until the server has answered (a refusal
 * is shown in it), and it quotes the name of what it is about: an assertion on that name right after the click
 * would find it twice.
 */
async function confirmInDialog(page: Page, title: RegExp, confirm: RegExp) {
  const dialog = page.getByRole("dialog", { name: title });
  await dialog.getByRole("button", { name: confirm }).click();
  await expect(dialog).toBeHidden({ timeout: 15_000 });
}

/** A row shows one action; the others are in its "More actions" menu, which opens over the page. */
async function chooseRowAction(page: Page, row: Locator, name: RegExp) {
  await row.getByRole("button", { name: / 的更多操作$|^More actions for / }).click();
  await page.getByRole("menuitem", { name }).click();
}

/** Tells whether the page is still the one loaded now: a form that saved must not make the browser load it again. */
async function watchForReload(page: Page) {
  await page.evaluate(() => { (window as Window & { firstLoad?: boolean }).firstLoad = true; });
  return () => page.evaluate(() => (window as Window & { firstLoad?: boolean }).firstLoad === true);
}

test("snippet create, search, edit and delete", async ({ page }) => {
  await page.goto("/snippets");
  // The header's command (an empty list offers the same one).
  await page.getByRole("button", { name: /新建片段|New snippet/i }).first().click();
  const create = page.getByRole("dialog", { name: /新建代码片段|New code snippet/i });
  await create.getByLabel(/标题|Title/i).fill(marker);
  await create.getByLabel(/内容|Content/i).fill("echo e2e");
  await create.getByRole("button", { name: /创建|Create/i }).click();
  await expect(page.getByText(marker, { exact: true })).toBeVisible();
  await page.getByRole("searchbox", { name: /搜索代码片段|Search snippets/i }).fill(marker);
  await expect(page.getByText(marker, { exact: true })).toBeVisible();
  // Edit and delete are in the row's actions menu.
  const snippetCard = (title: string) => page.getByText(title, { exact: true }).locator("xpath=ancestor::*[@data-card][1]");
  await chooseRowAction(page, snippetCard(marker), /^(?:编辑|Edit)$/);
  const edit = page.getByRole("dialog", { name: /编辑代码片段|Edit code snippet/i });
  await edit.getByLabel(/标题|Title/i).fill(`${marker}-edited`);
  await edit.getByRole("button", { name: /保存|Save/i }).click();
  await expect(page.getByText(`${marker}-edited`, { exact: true })).toBeVisible();
  await chooseRowAction(page, snippetCard(`${marker}-edited`), /^(?:删除|Delete)$/);
  await page.getByRole("dialog", { name: /删除代码片段|Delete code snippet/i }).getByRole("button", { name: /^(确认删除|Delete)$/i }).click();
  await expect(page.getByText(`${marker}-edited`, { exact: true })).toBeHidden();
});

test("announcement create, search, edit and delete", async ({ page }) => {
  await page.goto("/announcements");
  // The form opens from the header (an empty list offers the same command).
  await page.getByRole("button", { name: /^(发布公告|Post announcement)$/i }).first().click();
  await page.getByLabel(/标题|Title/i).fill(marker);
  await page.getByLabel(/内容|Content/i).fill("E2E announcement body");
  await page.getByRole("button", { name: /发布公告|Publish announcement/i }).click();
  await expect(page.getByText(marker, { exact: true })).toBeVisible();
  await page.getByRole("searchbox", { name: /搜索公告|Search announcements/i }).fill(marker);
  // Edit and delete are in the row's actions menu.
  const announcementCard = (title: string) => page.getByText(title, { exact: true }).locator("xpath=ancestor::*[@data-card][1]");
  await chooseRowAction(page, announcementCard(marker), /^(?:编辑|Edit)$/);
  const edit = page.getByRole("dialog");
  await edit.getByLabel(/标题|Title/i).fill(`${marker}-edited`);
  await edit.getByRole("button", { name: /保存|Save/i }).click();
  await expect(page.getByText(`${marker}-edited`, { exact: true })).toBeVisible();
  await chooseRowAction(page, announcementCard(`${marker}-edited`), /^(?:删除|Delete)$/);
  await page.getByRole("dialog", { name: /删除公告|Delete announcement/i }).getByRole("button", { name: /^(确认删除|Delete)$/i }).click();
  await expect(page.getByText(`${marker}-edited`, { exact: true })).toBeHidden();
});

/** A card's secondary actions open from its "more" button, named after the card ("More actions for …"). */
async function openRowActions(page: Page, card: Locator, name: string) {
  const pattern = name.replace(/[.*+?^${}()|[\]\\]/g, "\\$&");
  await card.getByRole("button", { name: new RegExp(`^(?:${pattern} 的更多操作|More actions for ${pattern})$`) }).click();
  await expect(page.getByRole("menu")).toBeVisible();
}

test("alert rule create, toggle and delete", async ({ page }) => {
  await page.goto("/alert-rules");
  await page.getByRole("button", { name: /创建告警规则|Create alert rule/i }).click();
  await page.getByLabel(/规则名称|Rule name/i).fill(marker);
  await page.getByLabel(/阈值|Threshold/i).fill("99");
  await page.getByRole("button", { name: /创建规则|Create rule/i }).click();
  await expect(page.getByText(marker, { exact: true })).toBeVisible();
  const rule = page.locator("article").filter({ has: page.getByRole("heading", { name: marker, exact: true }) });
  // Pause, test send and delete are in the rule's actions menu.
  await openRowActions(page, rule, marker);
  await page.getByRole("menuitem", { name: /^(?:暂停|Pause)$/ }).click();
  await expect(rule.getByText(/^(?:已暂停|Paused)$/)).toBeVisible();
  await openRowActions(page, rule, marker);
  await expect(page.getByRole("menuitem", { name: /^(?:启用|Enable)$/ })).toBeVisible();
  await page.getByRole("menuitem", { name: /^(?:删除|Delete)$/ }).click();
  await confirmInDialog(page, /删除告警规则|Delete alert rule/i, /^(确认删除|Delete)$/i);
  await expect(page.getByText(marker, { exact: true })).toBeHidden();
});

test("command template create and delete without deployment", async ({ page }) => {
  await page.goto("/templates");
  await page.getByRole("button", { name: /创建模板|New template/i }).click();
  await page.getByLabel(/模板名称|Template name/i).fill(marker);
  await page.getByLabel(/^(?:命令内容|Command)$/i).fill("echo e2e");
  await page.getByRole("button", { name: /^创建模板$|^Create template$/i }).click();
  await expect(page.getByText(marker, { exact: true })).toBeVisible();
  const card = page.getByText(marker, { exact: true }).locator("xpath=ancestor::*[self::article or @data-card][1]");
  await chooseRowAction(page, card, /^(?:删除|Delete)$/);
  await confirmInDialog(page, /删除命令模板|Delete command template/i, /^(确认删除|Delete)$/i);
  await expect(page.getByText(marker, { exact: true })).toBeHidden();
});

test("ticket create and dynamic detail page", async ({ page }) => {
  test.setTimeout(180_000);
  await page.goto("/tickets");
  // The form opens from the header (an empty list offers the same command).
  await page.getByRole("button", { name: /^(新建工单|New ticket)$/i }).first().click();
  await page.getByRole("textbox", { name: /^(标题|Title)$/i }).fill(marker);
  await page.getByRole("textbox", { name: /^(描述|Description)$/i }).fill("E2E ticket body");
  const sameLoad = await watchForReload(page);
  const submit = page.getByRole("button", { name: /提交工单|Submit ticket/i });
  await submit.click();
  const link = page.getByRole("link", { name: new RegExp(marker) });
  await expect(link).toBeVisible();
  await expect(submit).toBeHidden();
  await expect(page).toHaveURL(/\/tickets$/);
  expect(await sameLoad()).toBe(true);
  await link.click();
  await expect(page).toHaveURL(/\/tickets\/[^/]+$/);
  await expect(page.getByRole("heading", { level: 1, name: marker, exact: true })).toBeVisible();
});

test("API token create, plaintext display and revoke", async ({ page }) => {
  await page.goto("/api-tokens");
  // The form opens from the header (an empty list offers the same command).
  await page.getByRole("button", { name: /^(创建 API Token|Create API token)$/i }).first().click();
  await page.getByLabel(/Token 名称|Token name/i).fill(marker);
  await page.getByRole("button", { name: /创建 Token|Create Token/i }).click();
  await expect(page.locator("code").filter({ hasText: /\S+/ }).first()).toBeVisible();
  await expect(page.getByText(marker, { exact: true })).toBeVisible();
  await page.getByRole("button", { name: new RegExp(`撤销.*${marker}|Revoke.*${marker}`, "i") }).click();
  const dialog = page.getByRole("dialog", { name: /确认撤销|Revoke this API token/i });
  await dialog.getByRole("button", { name: /^(确认撤销|Revoke)$/i }).click();
  await expect(page.getByText(/已撤销|Revoked/i).last()).toBeVisible();
});

test("scheduled task create, search, pause and delete without execution", async ({ page }) => {
  await page.goto("/scheduled-tasks");
  await page.getByRole("button", { name: /创建定时任务|Create scheduled task/i }).first().click();
  const targetNodes = page.getByRole("group", { name: /目标服务器|Target servers/i });
  await expect(targetNodes).toBeVisible();
  await page.getByRole("textbox", { name: /任务名称|Task name/i }).fill(marker);
  await page.getByRole("textbox", { name: /Cron 表达式|Cron expression/i }).fill("0 0 31 12 *");
  await page.getByRole("textbox", { name: /^(?:命令内容|Command)$/i }).fill("echo e2e-safe");
  const server = targetNodes.locator('input[type="checkbox"]:not(:disabled)').first();
  await expect(server).toBeEnabled();
  await server.check();
  await page.getByRole("button", { name: /创建任务|Create task/i }).click();
  await page.getByRole("searchbox", { name: /搜索定时任务|Search scheduled/i }).fill(marker);
  await expect(page.getByText(marker, { exact: true })).toBeVisible();
  const task = page.locator("article").filter({ has: page.getByRole("heading", { name: marker, exact: true }) });
  await chooseRowAction(page, task, /^(?:暂停|Pause)$/);
  // The item names what it will do next: "Resume" once paused.
  await task.getByRole("button", { name: / 的更多操作$|^More actions for / }).click();
  await expect(page.getByRole("menuitem", { name: /^(?:恢复|Resume)$/ })).toBeVisible();
  await page.keyboard.press("Escape");
  await chooseRowAction(page, task, /^(?:删除|Delete)$/);
  await confirmInDialog(page, /确认删除定时任务|Delete scheduled task/i, /^(确认删除|Delete)$/i);
  await expect(page.getByText(marker, { exact: true })).toBeHidden();
});

async function createPlaybook(page: Page, name: string) {
  await page.goto("/playbooks");
  await page.getByRole("button", { name: /新建 Playbook|New Playbook/i }).first().click();
  await expect(page.getByText(/当前客户暂无可用服务器|No server available in this customer/i)).toBeHidden();
  await page.getByLabel(/Playbook 名称|Playbook Name/i).fill(name);
  await page.getByLabel(/步骤名称|Step name/i).fill("safe dry run");
  await page.getByRole("textbox", { name: /^(?:命令|Command)$/i }).fill("echo e2e-safe");
  const targetVps = page.getByRole("group", { name: /目标服务器|Target server/i }).locator('input[type="checkbox"]:not(:disabled)').first();
  await expect(targetVps).toBeEnabled();
  await targetVps.check();
  await page.getByRole("button", { name: /保存 Playbook|Save Playbook/i }).click();
  await expect(page.getByText(name, { exact: true })).toBeVisible();
  return page.getByText(name, { exact: true }).locator("xpath=ancestor::article[1]");
}

test("playbook create, toggle and delete before execution", async ({ page }) => {
  const card = await createPlaybook(page, marker);
  // The switch names what it will do: a new playbook is enabled, so it offers "Disable", then "Enable".
  await chooseRowAction(page, card, /^(停用|Disable)$/);
  await card.getByRole("button", { name: / 的更多操作$|^More actions for / }).click();
  await expect(page.getByRole("menuitem", { name: /^(启用|Enable)$/ })).toBeVisible();
  await page.keyboard.press("Escape");
  await chooseRowAction(page, card, /^(?:删除|Delete)$/);
  await confirmInDialog(page, /删除 Playbook|Delete Playbook/i, /确认删除|Confirm Delete/i);
  await expect(page.getByText(marker, { exact: true })).toBeHidden();
});

test("a playbook found by a search is edited in place", async ({ page }) => {
  const name = `${marker}-search`;
  await createPlaybook(page, name);
  const search = page.getByRole("searchbox", { name: /^(搜索|Search)$/ });
  await search.fill(name);
  await expect(page).toHaveURL(new RegExp(`q=${name}`));
  const sameLoad = await watchForReload(page);
  const card = page.getByText(name, { exact: true }).locator("xpath=ancestor::article[1]");
  await chooseRowAction(page, card, /^(编辑|Edit)$/);
  await page.getByLabel(/说明（可选）|Description \(optional\)/).fill("found by its name");
  const save = page.getByRole("button", { name: /^(保存修改|Save changes)$/ });
  await save.click();
  await expect(card.getByText("found by its name")).toBeVisible();
  await expect(save).toBeHidden();
  await expect(search).toHaveValue(name);
  expect(await sameLoad()).toBe(true);
  await chooseRowAction(page, card, /^(?:删除|Delete)$/);
  await confirmInDialog(page, /删除 Playbook|Delete Playbook/i, /确认删除|Confirm Delete/i);
  await expect(page.getByText(name, { exact: true })).toBeHidden();
});

test("playbook dry-run completes safely and can then be deleted", async ({ page }) => {
  const name = `${marker}-dry-run`;
  const card = await createPlaybook(page, name);
  await chooseRowAction(page, card, /Dry-run/i);
  // A run started here opens the history on it: "演练" in Chinese, "dry run" in English.
  await expect(card.getByText(/(?:已完成 · 演练|Completed · dry[- ]?run)/i)).toBeVisible({ timeout: 15_000 });
  await chooseRowAction(page, card, /^(?:删除|Delete)$/);
  await confirmInDialog(page, /删除 Playbook|Delete Playbook/i, /确认删除|Confirm Delete/i);
  await expect(page.getByText(name, { exact: true })).toBeHidden();
});

test("cost entry create, edit and delete", async ({ page }) => {
  await page.goto("/cost-summary");
  await page.getByRole("button", { name: /新增条目|New Entry/i }).click();
  const dialog = page.getByRole("dialog");
  await dialog.getByLabel(/服务提供方|Provider/i).fill(marker);
  await dialog.getByLabel(/金额|Amount/i).fill("12.34");
  await dialog.getByLabel(/备注|Notes/i).fill("e2e cost");
  await dialog.getByRole("button", { name: /保存条目|Save Entry/i }).click();
  const row = page.getByRole("row").filter({ hasText: marker });
  await expect(row).toBeVisible();
  await row.getByRole("button", { name: /编辑|Edit/i }).click();
  const edit = page.getByRole("dialog");
  await edit.getByLabel(/金额|Amount/i).fill("23.45");
  await edit.getByRole("button", { name: /保存条目|Save Entry/i }).click();
  await expect(page.getByRole("row").filter({ hasText: marker })).toContainText("23.45");
  await chooseRowAction(page, page.getByRole("row").filter({ hasText: marker }), /^(?:删除|Delete)$/);
  await page.getByRole("dialog", { name: /删除条目|Delete Entry/i }).getByRole("button", { name: /确认删除|Confirm Delete/i }).click();
  await expect(page.getByRole("row").filter({ hasText: marker })).toBeHidden();
});

/**
 * A password an administrator sets (a new account, a reset) is shown once, in a dialog that keeps the page
 * covered until it is acknowledged.
 */
async function acknowledgeTemporaryPassword(page: Page, username: string, password: string) {
  const dialog = page.getByRole("dialog", { name: new RegExp(`^(?:${username} 的临时密码|Temporary password for ${username})$`) });
  await expect(dialog.getByTestId("one-time-password")).toHaveText(password);
  await dialog.getByRole("button", { name: /^(?:我已记下|I have saved it)$/ }).click();
  await expect(dialog).toBeHidden();
}

test("user create, password reset, disable and enable", async ({ page }) => {
  const username = `${fixtureNames().user}${Date.now()}`;
  await page.goto("/users");
  await page.getByRole("button", { name: /创建用户|Create user/i }).click();
  await page.getByLabel(/用户名|Username/i).fill(username);
  await page.getByLabel(/显示名称|Display name/i).fill(marker);
  await page.getByLabel(/密码 \*|Password \*/i).fill("Qa-User-2026!safe");
  await page.getByRole("button", { name: /确认创建|Confirm create/i }).click();
  await acknowledgeTemporaryPassword(page, username, "Qa-User-2026!safe");
  await expect(page.getByText(`@${username}`, { exact: true })).toBeVisible();
  const row = page.getByText(`@${username}`, { exact: true }).locator("xpath=ancestor::div[contains(@class,'sm:items-center')][1]");
  await chooseRowAction(page, row, /^(?:重置密码|Reset password)$/);
  const reset = page.getByRole("dialog", { name: new RegExp(`^(?:重置 ${username} 的密码|Reset ${username}'s password)$`) });
  await reset.locator('input[type="password"]').fill("Qa-User-2026!reset");
  await reset.getByRole("button", { name: /确认重置|^Reset password$/i }).click();
  await acknowledgeTemporaryPassword(page, username, "Qa-User-2026!reset");
  await chooseRowAction(page, row, /^(?:禁用|Disable)$/);
  // Disabling ends the account's sessions at once, so it asks first.
  await confirmInDialog(page, /禁用账号|Disable account/i, /^(?:禁用|Disable)$/i);
  // Enabling is in the same menu once the account is disabled.
  await chooseRowAction(page, page.getByText(`@${username}`, { exact: true }).locator("xpath=ancestor::div[contains(@class,'sm:items-center')][1]"), /^(?:启用|Enable)$/);
});

test("backup schedule create, pause and delete without running backup", async ({ page }) => {
  await page.goto("/backups");
  // Section titles are <h2> inside <summary>; a bare getByText regex also
  // matches the card description paragraph ("...辅助规划定时备份...").
  await page.getByRole("heading", { name: /定时备份|Scheduled backups/i }).click();
  await page.locator("#schedule-backup-name").fill(marker);
  await page.locator("#schedule-backup-cron").fill("0 0 31 12 *");
  await page.locator("#schedule-backup-retention").fill("1");
  await page.getByRole("button", { name: /创建备份计划|Create backup schedule/i }).click();
  const item = page.getByText(marker, { exact: true }).locator("xpath=ancestor::div[contains(@class,'px-4')][1]");
  await expect(item).toBeVisible();
  // The button names what it will do: "Pause" on an active schedule, "Resume" on a paused one.
  await item.getByRole("button", { name: /^(?:暂停|Pause)$/i }).click();
  await expect(item.getByRole("button", { name: /^(?:恢复|Resume)$/i })).toBeVisible();
  await item.getByRole("button", { name: /删除|Delete/i }).click();
  await page.getByRole("dialog", { name: /删除备份计划|Delete backup schedule/i }).getByRole("button", { name: /^(确认删除|Delete)$/i }).click();
  await expect(page.getByText(marker, { exact: true })).toBeHidden();
});
