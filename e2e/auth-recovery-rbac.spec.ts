import { randomBytes } from "node:crypto";
import { generate } from "otplib";
import type { Page } from "@playwright/test";
import { test, expect, responseFor } from "./helpers/local-journey";

test.use({ trace: "off", screenshot: "off", video: "off" });
test("factor enrollment revokes old sessions and recovery codes are single use", async ({ lab }) => {
  const pass = `T4!${randomBytes(20).toString("hex")}`;
  const user = await lab.actor(await lab.team("auth"), "viewer", pass);
  const signIn = async () => {
    const ctx = await lab.context();
    const page = await lab.page(ctx, "/login?next=/account/security");
    await page.getByLabel(/用户名|Username/i).fill(user);
    await page.getByLabel(/密码|Password/i).fill(pass);
    await page.getByRole("button", { name: /登录|Sign in|Log in/i }).click();
    return page;
  };
  const main = await signIn(), old = await signIn();
  for (const p of [main, old]) await expect(p).toHaveURL(/\/account\/security$/);
  const section = main.locator('[id="2fa"]');
  await section.getByLabel(/当前密码|Current password/i).fill(pass);
  await section.getByRole("button", { name: /开启两步验证|Enable 2FA/i }).click();
  const secret = (await section.locator("code").first().innerText()).trim();
  await section.getByLabel(/6位验证码|6-digit code/i).fill(await generate({ secret }));
  await section.getByRole("button", { name: /确认启用|Verify and enable/i }).click();
  await expect(section.locator("code")).toHaveCount(10);
  const codes = await section.locator("code").allTextContents();
  const done = section.getByRole("button", { name: /^(完成|Done)$/i });
  await expect(done).toBeDisabled();
  await section.getByRole("checkbox").check();
  await done.click();
  expect((await main.request.get("/api/notifications")).status()).toBe(200);
  expect((await old.request.get("/api/notifications")).status()).toBe(401);
  await old.goto("/account/security");
  await expect(old).toHaveURL(/\/login\?/);
  const recover = async (p: Page, code: string) => {
    await expect(p).toHaveURL(/\/login\/verify-2fa/);
    const field = p.locator("#two-factor-recovery-code");
    // The switch is drawn before the page can react to it: press it until the field is there.
    await expect(async () => {
      await p.getByText(/使用恢复码|Use a recovery code/i, { exact: true }).click();
      await expect(field).toBeVisible({ timeout: 500 });
    }).toPass();
    await field.fill(code);
    const verified = responseFor(p, "/api/auth/2fa/verify-login", "POST");
    await p.locator('form button[type="submit"]').click();
    return (await verified).status();
  };
  const first = await signIn();
  expect(await recover(first, codes[0]!)).toBe(200);
  await expect(first).toHaveURL(/\/account\/security$/);
  const repeat = await signIn();
  expect(await recover(repeat, codes[0]!)).toBe(400);
  expect((await repeat.request.get("/api/notifications")).status()).toBe(401);
  const security = first.locator('[id="2fa"]');
  await security.getByRole("button", { name: /关闭两步验证|Disable 2FA/i }).click();
  await security.getByLabel(/验证码或恢复码|Authenticator or recovery code/i).fill(codes[1]!);
  await security.getByRole("button", { name: /确认关闭|^Disable 2FA$/i }).click();
  await expect(security.getByRole("button", { name: /开启两步验证|Enable 2FA/i })).toBeVisible();
  await expect(await signIn()).toHaveURL(/\/account\/security$/);
});
