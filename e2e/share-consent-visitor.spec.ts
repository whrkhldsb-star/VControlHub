import { readFile, writeFile } from "node:fs/promises";
import path from "node:path";
import { test, expect, prisma, csrf, switchCustomer, responseFor } from "./helpers/local-journey";

test.use({ trace: "off", screenshot: "off" });

function silentWav() {
  // One second of mono 16-bit PCM at 8 kHz.
  const samples = 8000, bytes = samples * 2;
  const wav = Buffer.alloc(44 + bytes);
  wav.write("RIFF", 0);
  wav.writeUInt32LE(wav.length - 8, 4);
  wav.write("WAVEfmt ", 8);
  wav.writeUInt32LE(16, 16);
  wav.writeUInt16LE(1, 20);
  wav.writeUInt16LE(1, 22);
  wav.writeUInt32LE(samples, 24);
  wav.writeUInt32LE(bytes, 28);
  wav.writeUInt16LE(2, 32);
  wav.writeUInt16LE(16, 34);
  wav.write("data", 36);
  wav.writeUInt32LE(bytes, 40);
  return wav;
}

test("opening shared audio plays in a new tab with the same download allowance", async ({ lab }) => {
  const team = await lab.team("audio");
  const owner = await lab.context(await lab.actor(team, "admin"));
  const node = await lab.storage(team);
  await writeFile(path.join(node.root, "silence.wav"), silentWav());
  const created = await owner.request.post("/api/share-links", {
    headers: await csrf(owner), data: { storageNodeId: node.id, path: "silence.wav", entryType: "FILE", maxDownloads: 1 },
  });
  expect(created.status()).toBe(201);
  const { share, token } = await created.json();
  const landing = await lab.page(await lab.context(), `/share/${token}`);
  await expect(landing.locator("audio")).toHaveCount(0);
  const opened = landing.waitForEvent("popup");
  await landing.getByRole("link", { name: /打开文件|Open file/i }).click();
  const player = await opened;
  const audio = player.locator("audio[controls]");
  await expect(audio).toHaveJSProperty("duration", 1);
  await audio.evaluate(element => (element as HTMLAudioElement).play());
  await player.reload();
  await expect(audio).toHaveJSProperty("duration", 1);
  expect((await prisma.shareLink.findUniqueOrThrow({ where: { id: share.id } })).accessCount).toBe(1);
});

test("anonymous share bytes, expiry and revoke; dirty edit and revision-bound All purge", async ({ lab }) => {
  const a = await lab.team("share-a"), b = await lab.team("share-b");
  const ctx = await lab.context(await lab.actor(a, "admin")), headers = await csrf(ctx);
  const node = await lab.storage(a), other = await lab.storage(b);
  const file = `${lab.key}.txt`, bytes = Buffer.from(`visitor ${lab.key}`);
  await writeFile(path.join(node.root, file), bytes);
  const entry = await prisma.fileEntry.create({ data: { name: file, relativePath: file, storageNodeId: node.id, size: BigInt(bytes.length), entryType: "FILE" } });
  const create = async (suffix: string) => {
    const res = await ctx.request.post("/api/share-links", { headers, data: { fileEntryId: entry.id, name: `${lab.key}-${suffix}` } });
    expect(res.status()).toBe(201);
    return await res.json() as { share: { id: string; name: string }; token: string };
  };
  // Specs before this one leave revoked links behind; the purge of every customer must count only its own.
  await prisma.shareLink.deleteMany({ where: { OR: [{ revokedAt: { not: null } }, { expiresAt: { lt: new Date() } }] } });
  const active = await create("active"), revoked = await create("revoke"), expired = await create("expire");
  const visitor = await lab.context(), landing = await lab.page(visitor, `/share/${revoked.token}`);
  const download = landing.waitForEvent("download");
  await landing.getByRole("link", { name: /下载文件|Download file/i }).click();
  expect(await readFile((await (await download).path())!)).toEqual(bytes);
  expect((await ctx.request.delete(`/api/share-links?id=${revoked.share.id}`, { headers })).status()).toBe(200);
  await prisma.shareLink.update({ where: { id: expired.share.id }, data: { expiresAt: new Date(Date.now() - 60_000) } });
  for (const link of [revoked, expired]) expect((await visitor.request.get(`/api/share/${link.token}`)).status()).toBe(404);
  const page = await lab.page(ctx, "/shares");
  const row = page.locator("[data-list-row],article").filter({ hasText: active.share.name }).last();
  await row.getByRole("button", { name: /Edit/i }).click();
  const edit = page.getByRole("dialog", { name: "Edit share link" });
  await edit.getByLabel("Display name").fill("unsaved change");
  await page.keyboard.press("Escape");
  await page.getByRole("button", { name: /Keep editing/i }).click();
  await expect(edit.getByLabel("Display name")).toHaveValue("unsaved change");
  await page.keyboard.press("Escape");
  await page.getByRole("button", { name: /Discard/i, exact: false }).click();
  await expect(edit).toBeHidden();
  expect((await prisma.shareLink.findUniqueOrThrow({ where: { id: active.share.id } })).name).toBe(active.share.name);
  const params = "/api/share-links?previewPurge=inactive";
  const own = await (await ctx.request.get(params)).json();
  expect(own).toMatchObject({ teamId: a, links: 2, customers: 1 });
  await switchCustomer(page, null);
  await page.goto("/shares");
  await page.getByRole("button", { name: "Clean up inactive links" }).click();
  const dialog = page.getByRole("dialog", { name: /Delete every revoked/i });
  const consent = dialog.getByRole("checkbox"), submit = dialog.getByRole("button", { name: "Delete inactive records" });
  await expect(submit).toBeDisabled();
  const preview = await (await ctx.request.get(params)).json();
  // All really deletes every matching row. Refuse if anything else is present in this disposable DB.
  expect(preview).toMatchObject({ allCustomers: true, links: 2, customers: 1 });
  expect(preview.logs).toBeGreaterThan(0);
  expect((await ctx.request.delete("/api/share-links?purge=inactive", { headers: { ...headers, "x-purge-revision": preview.revision } })).status()).toBe(409);
  const extra = await prisma.shareLink.create({ data: { tokenHash: lab.key, path: file, storageNodeId: other.id, teamId: b, revokedAt: new Date() } });
  await prisma.shareAccessLog.create({ data: { shareLinkId: extra.id, action: "view" } });
  await consent.check();
  const stale = responseFor(page, "/api/share-links", "DELETE");
  await submit.click();
  expect((await stale).status()).toBe(409);
  const ids = [extra.id, revoked.share.id, expired.share.id];
  expect(await prisma.shareLink.count({ where: { id: { in: ids } } })).toBe(3);
  await dialog.getByRole("button", { name: "Review again" }).click();
  await expect(consent).not.toBeChecked();
  const fresh = await (await ctx.request.get(params)).json();
  expect(fresh).toMatchObject({ links: 3, customers: 2 });
  expect(fresh.revision).not.toBe(preview.revision);
  await consent.check();
  const purged = responseFor(page, "/api/share-links", "DELETE");
  await submit.click();
  const result = await purged;
  expect(result.status()).toBe(200);
  expect(result.request().headers()).toMatchObject({ "x-confirm-all-customers": "1", "x-purge-revision": fresh.revision });
  expect(await result.json()).toMatchObject({ deleted: 3 });
  expect(await prisma.shareAccessLog.count({ where: { shareLinkId: { in: ids } } })).toBe(0);
  expect(await prisma.shareLink.count({ where: { id: active.share.id } })).toBe(1);
});

test("quick share publishes the uploaded file and keeps its link through the records refresh", async ({ lab }) => {
  const team = await lab.team("quick");
  const owner = await lab.context(await lab.actor(team, "admin"));
  const node = await lab.storage(team);
  const page = await lab.page(owner, "/shares");
  const panel = page.getByRole("region", { name: "Quick share" });
  const chooser = page.waitForEvent("filechooser");
  await panel.getByRole("button", { name: "Choose or drop files to upload and share" }).click();
  const name = `${lab.key}.txt`, buffer = Buffer.from("Quick share with an anonymous visitor");
  await (await chooser).setFiles({ name, mimeType: "text/plain", buffer });
  await expect(page.getByRole("heading", { name, exact: true })).toBeVisible();
  const link = panel.getByRole("link");
  await expect(link).toHaveAttribute("href", /\/share\/[\w-]+$/);
  const url = new URL((await link.getAttribute("href"))!);
  const visitor = await lab.context();
  const response = await visitor.request.get(`/api${url.pathname}`);
  expect(response.status()).toBe(200);
  expect(await response.body()).toEqual(buffer);
  const share = await prisma.shareLink.findFirstOrThrow({ where: { storageNodeId: node.id, name } });
  expect(share.path).toMatch(/^QuickShare\//);
  const lifetimeHours = (share.expiresAt!.getTime() - share.createdAt.getTime()) / 3_600_000;
  expect(lifetimeHours).toBeCloseTo(24, 1);
});
