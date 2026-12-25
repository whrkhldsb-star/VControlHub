import { createHash } from "node:crypto";
import { networkInterfaces } from "node:os";
import { isLocalHostLiteral } from "../src/lib/server/host-address";
import type { BrowserContext, Locator, Page } from "@playwright/test";
import { Client } from "pg";
import { utils } from "ssh2";
import { installDirectSession } from "./helpers/direct-session";
import { startScriptedSshServer } from "./helpers/scripted-ssh-server";
import { decryptServerPassword, encryptServerPassword, encryptSshPrivateKey } from "../src/lib/ssh/ssh-key-crypto";
import { expect, test } from "./helpers/test";

/**
 * A Linux node's login can be changed from its edit form: the username, the
 * password, and a switch to an SSH key from the library. Saving logs in with
 * the new credential first, so a wrong one is refused and nothing changes.
 * The fixture binds a private local interface on an ephemeral port, as a server
 * in the same network would, and only admits this machine as its peer.
 */

async function openNodeDetails(page: Page, serverName: string): Promise<Locator> {
  const url = `/servers?query=${encodeURIComponent(serverName)}`;
  await page.goto(url, { waitUntil: "domcontentloaded" }).catch(async (error: unknown) => {
    // The dev server reloads Firefox/WebKit pages once as they load; that
    // reload lands on the same URL, so only it is tolerated.
    if (!/interrupted by another navigation|NS_BINDING_ABORTED/.test(String(error))) throw error;
    await expect(page).toHaveURL(new RegExp(encodeURIComponent(serverName) + "$"));
  });
  const button = page.locator("[data-server-card]").filter({ hasText: serverName }).getByRole("button", { name: /查看详情|View details/i });
  const dialog = page.getByRole("dialog");
  // Development reloads can replace a card between its first paint and hydration.
  await expect(async () => {
    if (!(await dialog.isVisible())) await button.click({ timeout: 3_000 });
    await expect(dialog).toBeVisible({ timeout: 2_000 });
  }).toPass({ timeout: 20_000 });
  return dialog;
}

/** A server's profile changes stand in the "⋯" menu of its details; the menu opens in a portal above the dialog. */
async function chooseFromServerMenu(details: Locator, name: RegExp) {
  await details.getByRole("button", { name: /的更多操作|More actions for/ }).first().click({ timeout: 3_000 });
  await details.page().getByRole("menuitem", { name }).click({ timeout: 3_000 });
}

async function openEditForm(context: BrowserContext, serverName: string): Promise<Locator> {
  // A credential save refreshes the current route. A fresh tab reads the saved
  // login without competing with a refresh still completing in the previous tab.
  for (const page of context.pages()) await page.close();
  const dialog = await openNodeDetails(await context.newPage(), serverName);
  const form = dialog.getByRole("form", { name: /编辑服务器|Edit server/i });
  await expect(async () => {
    if (!(await form.isVisible())) await chooseFromServerMenu(dialog, /编辑服务器|Edit server/i);
    await expect(form).toBeVisible({ timeout: 2_000 });
  }).toPass({ timeout: 20_000 });
  return form;
}

/** Waits for the save's own result (the form holds other status regions). */
async function expectSaved(form: Locator) {
  await expect(form.locator("div[role=status]").filter({ hasText: /服务器已更新/ })).toBeVisible({ timeout: 30_000 });
}

test("a node's username, password and SSH key can be changed, and a wrong credential is refused", async ({ browser, baseURL }, testInfo) => {
  test.setTimeout(240_000);
  const suffix = testInfo.project.name;
  const SERVER_ID = `e2e-cred-edit-${suffix}`;
  const SERVER_NAME = `cred-edit-${suffix}`;
  const KEY_NAME = `cred-edit-key-${suffix}`;
  const key = utils.generateKeyPairSync("ed25519");
  const keyBlob = Buffer.from(key.public.trim().split(/\s+/)[1]!, "base64");
  const keyFingerprint = `SHA256:${createHash("sha256").update(keyBlob).digest("base64").replace(/=+$/, "")}`;
  const candidates = Object.values(networkInterfaces()).flat().filter(ip => ip?.family === "IPv4" && !ip.internal)
    .map(ip => ip!.address).filter(ip => /^(10\.|192\.168\.|172\.(1[6-9]|2\d|3[01])\.)/.test(ip));
  const host = process.env.E2E_SSH_FIXTURE_HOST ?? candidates[0];
  if (!host || !candidates.includes(host)) throw new Error("Credential E2E requires a private local interface (E2E_SSH_FIXTURE_HOST)");
  expect(isLocalHostLiteral(host)).toBe(false);
  const fake = await startScriptedSshServer({
    username: "first",
    password: "first-pass",
    accounts: [{ username: "second", password: "second-pass" }, { username: "keyed", publicKey: key.public }],
    host,
  });
  const db = new Client({ connectionString: process.env.DATABASE_URL });
  await db.connect();
  try {
    const user = await db.query<{ id: string; currentTeamId: string | null }>(`SELECT id, "currentTeamId" FROM "User" WHERE username = $1`, [process.env.E2E_DIRECT_USER ?? "admin"]);
    const teamId = user.rows[0]?.currentTeamId ?? null;
    await db.query(`DELETE FROM servers WHERE id = $1`, [SERVER_ID]);
    await db.query(`DELETE FROM "SshKey" WHERE name = $1`, [KEY_NAME]);
    await db.query(
      `INSERT INTO servers (id, name, host, port, username, "connectionType", password, "hostKeySha256", tags, "teamId", "updatedAt")
       VALUES ($1, $2, $7, $3, 'first', 'PASSWORD', $4, $5, '{}', $6, now())`,
      [SERVER_ID, SERVER_NAME, fake.port, encryptServerPassword("first-pass"), fake.fingerprint, teamId, host],
    );
    const keyRow = await db.query<{ id: string }>(
      `INSERT INTO "SshKey" (id, name, fingerprint, "publicKey", "privateKey", "createdById", "teamId", "updatedAt")
       VALUES ('e2e-cred-key-' || $1, $2, $3, $4, $5, $6, $7, now()) RETURNING id`,
      [suffix, KEY_NAME, keyFingerprint, key.public, encryptSshPrivateKey(key.private), user.rows[0]!.id, teamId],
    );
    const row = async () => (await db.query<{ username: string; connectionType: string; password: string | null; sshKeyId: string | null }>(
      `SELECT username, "connectionType", password, "sshKeyId" FROM servers WHERE id = $1`, [SERVER_ID])).rows[0]!;

    const context = await browser.newContext({ viewport: { width: 1366, height: 900 }, baseURL, locale: "zh-CN" });
    await installDirectSession(context);

    // 1. A wrong password is refused and the node keeps its login.
    let form = await openEditForm(context, SERVER_NAME);
    await form.getByLabel(/^用户名$/).fill("second");
    await form.locator('input[name="password"]').fill("not-the-password");
    await form.getByRole("button", { name: /保存并校验连接/ }).click();
    // The refusal comes from the login itself, not from an unreachable server.
    await expect.poll(() => fake.authentications, { timeout: 60_000 }).toContainEqual({ username: "second", method: "password", accepted: false });
    await expect(form.getByRole("alert")).toContainText(`second@${host}`, { timeout: 30_000 });
    await expect(form.getByRole("alert")).not.toContainText("ECONNREFUSED");
    const unchanged = await row();
    expect(unchanged).toMatchObject({ username: "first", connectionType: "PASSWORD", sshKeyId: null });
    expect(decryptServerPassword(unchanged.password!)).toBe("first-pass");

    // 2. The operator corrects the refused login in the same form.
    await form.getByLabel(/^用户名$/).fill("second");
    await form.locator('input[name="password"]').fill("second-pass");
    await form.getByRole("button", { name: /保存并校验连接/ }).click();
    await expectSaved(form);
    const afterPassword = await row();
    expect(fake.authentications).toContainEqual({ username: "second", method: "password", accepted: true });
    expect(afterPassword).toMatchObject({ username: "second", connectionType: "PASSWORD" });
    expect(decryptServerPassword(afterPassword.password!)).toBe("second-pass");

    // 3. Switching to an SSH key: a key and its account replace the password.
    form = await openEditForm(context, SERVER_NAME);
    await form.getByRole("button", { name: "SSH 密钥", exact: true }).click();
    const keySelect = form.locator('select[name="sshKeyId"]');
    await keySelect.selectOption({ value: keyRow.rows[0]!.id });
    const selectedKey = keySelect.locator("option:checked");
    await expect(selectedKey).toContainText(KEY_NAME);
    await expect(selectedKey).toContainText(keyFingerprint);
    await form.getByLabel(/^用户名$/).fill("keyed");
    await form.getByRole("button", { name: /保存并校验连接/ }).click();
    await expectSaved(form);
    expect(await row()).toEqual({ username: "keyed", connectionType: "SSH_KEY", password: null, sshKeyId: keyRow.rows[0]!.id });
    expect(fake.authentications).toContainEqual({ username: "keyed", method: "publickey", accepted: true });

    // 4. Back to a password: the field is required, since nothing is kept.
    form = await openEditForm(context, SERVER_NAME);
    await expect(form.locator('select[name="sshKeyId"]')).toHaveValue(keyRow.rows[0]!.id);
    await form.getByRole("button", { name: "密码", exact: true }).click();
    await expect(form.locator('input[name="password"]')).toHaveAttribute("required", "");
    await context.close();
  } finally {
    await db.query(`DELETE FROM servers WHERE id = $1`, [SERVER_ID]).catch(() => undefined);
    await db.query(`DELETE FROM "SshKey" WHERE name = $1`, [KEY_NAME]).catch(() => undefined);
    await db.end();
    await fake.close();
  }
});

test("copies a server name with consecutive spaces and confirms deletion", async ({ browser, baseURL }, testInfo) => {
  const SERVER_ID = `e2e-delete-spaces-${testInfo.project.name}`;
  const spacedName = `${SERVER_ID}  west`;
  const db = new Client({ connectionString: process.env.DATABASE_URL });
  await db.connect();
  const context = await browser.newContext({ baseURL, locale: "zh-CN" });
  try {
    await db.query("DELETE FROM servers WHERE id = $1", [SERVER_ID]);
    await db.query(
      `INSERT INTO servers (id, name, host, username, tags, "teamId", "updatedAt")
       SELECT $1, $2, '192.0.2.99', 'fixture', '{}', "currentTeamId", now() FROM "User" WHERE username = $3`,
      [SERVER_ID, spacedName, process.env.E2E_DIRECT_USER ?? "admin"],
    );
    await installDirectSession(context);
    const page = await context.newPage();
    const details = await openNodeDetails(page, SERVER_ID);
    await chooseFromServerMenu(details, /删除服务器|Delete server/i);
    const confirm = details.locator('input[name="confirmName"]');
    await expect(confirm).toBeVisible();
    expect(await details.locator(`label[for="delete-confirm-name-${SERVER_ID}"]`).innerText()).toContain(spacedName);
    // Capture the browser clipboard write without depending on OS clipboard permissions.
    await page.evaluate(() => Object.defineProperty(navigator, "clipboard", {
      configurable: true, value: { writeText: async (text: string) => { window.sessionStorage.setItem("copied-server-name", text); } },
    }));
    await details.getByRole("button", { name: /复制服务器名称|Copy server name/i }).click();
    const copied = await page.evaluate(() => window.sessionStorage.getItem("copied-server-name"));
    expect(copied).toBe(spacedName);
    await confirm.fill(copied!);
    await details.getByRole("button", { name: /^(确认删除|Delete)$/i }).click();
    await expect.poll(async () => (await db.query("SELECT id FROM servers WHERE id = $1", [SERVER_ID])).rowCount).toBe(0);
  } finally {
    await context.close();
    await db.query("DELETE FROM servers WHERE id = $1", [SERVER_ID]);
    await db.end();
  }
});
