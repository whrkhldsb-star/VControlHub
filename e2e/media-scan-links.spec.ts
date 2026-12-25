import path from "node:path";
import { readFile, rm, writeFile, rename, mkdir } from "node:fs/promises";
import { test, expect, prisma, csrf, responseFor } from "./helpers/local-journey";
import { childPath } from "./helpers/test-database";
import { startMediaScan, waitForMediaScan } from "./helpers/media-scan";

test("durable worker scan restores its ID; deleting an image removes only its owned copy", async ({ lab }) => {
  const team = await lab.team("media"), node = await lab.storage(team);
  const perms = ["storage:read", "storage:write", "storage:delete", "media:manage", "image:read", "image:write"];
  const ctx = await lab.context(await lab.actor(team, perms)), headers = await csrf(ctx);
  const bytes = await readFile("public/icon-192x192.png");
  const dir = "nested", original = `${lab.key}.png`;
  await mkdir(path.join(node.root, dir));
  await writeFile(path.join(node.root, dir, original), bytes);
  const page = await lab.page(ctx, "/media?type=image");
  const scan = await startMediaScan(page);
  await page.goto("/notifications");
  await page.goto("/media?type=image");
  // The page before the reload asks as well; the browser drops the body of that answer.
  const restored = page.waitForResponse(async r => r.request().method() === "GET" && new URL(r.url()).pathname === "/api/media" && new URL(r.url()).searchParams.get("job") === "1"
    && (await r.json().catch(() => null))?.job?.id === scan.id);
  await page.reload();
  await restored;
  await waitForMediaScan(ctx.request, scan.id, `team:${team}`);
  const again = await ctx.request.post(scan.url, { headers });
  expect(again.status()).toBe(202);
  expect((await again.json()).job.id).toBe(scan.id);
  const other = await lab.context(await lab.actor(await lab.team("foreign"), perms));
  expect((await other.request.get(`/api/media?job=1&id=${scan.id}`)).status()).toBe(404);
  const upload = async (name: string) => {
    const uploaded = await ctx.request.post("/api/images/upload", { headers, multipart: { storageNodeId: node.id, relativePath: dir, file: { name, mimeType: "image/png", buffer: bytes } } });
    expect(uploaded.status()).toBe(201);
    const { id } = await uploaded.json();
    const row = await prisma.imageUpload.findUniqueOrThrow({ where: { id } });
    lab.defer(async () => { await rm(childPath(lab.roots.images, row.storageKey), { force: true }); await prisma.imageUpload.deleteMany({ where: { id } }); });
    return row;
  };
  const linked = await upload(`owned-${original}`), replaced = await upload(`replace-${original}`);
  const indexed = await ctx.request.post(`/api/media?job=1&nodeId=${node.id}`, { headers });
  expect(indexed.status()).toBe(202);
  await waitForMediaScan(ctx.request, (await indexed.json()).job.id, `team:${team}`);
  await page.getByRole("searchbox", { name: /Search media/i }).fill(original);
  await page.getByRole("button", { name: "Search", exact: true }).click();
  await expect(page.getByRole("link", { name: new RegExp(original) }).first()).toBeVisible();
  const item = await prisma.mediaItem.findFirstOrThrow({ where: { storageNodeId: node.id, fileEntryId: linked.id } });
  const stream = `/api/media/${item.id}/stream`;
  expect(await (await ctx.request.get(stream)).body()).toEqual(bytes);
  const replacement = Buffer.from("independent replacement");
  const replacedPath = childPath(node.root, replaced.relativePath!);
  await writeFile(replacedPath + ".new", replacement);
  // Windows refuses to replace a file while the app still has it open.
  await expect(() => rename(replacedPath + ".new", replacedPath)).toPass();
  await page.goto("/image-bed");
  await page.getByRole("searchbox", { name: /Image search/i }).fill(linked.filename);
  await page.getByRole("button", { name: "Search", exact: true }).click();
  // The other picture stays on screen until the search has answered.
  const remove = page.getByRole("button", { name: /Delete image/i });
  await expect(remove).toHaveCount(1);
  await expect(page.getByRole("button", { name: linked.filename, exact: true })).toBeVisible();
  await remove.click();
  const removed = responseFor(page, `/api/images/${linked.id}`, "DELETE");
  await page.getByRole("dialog", { name: /Delete image/i }).getByRole("button", { name: "Delete", exact: true }).click();
  expect((await removed).status()).toBe(200);
  expect((await ctx.request.get(stream)).status()).toBe(404);
  await expect(readFile(childPath(node.root, linked.relativePath!))).rejects.toMatchObject({ code: "ENOENT" });
  const preserved = await ctx.request.delete(`/api/images/${replaced.id}`, { headers });
  expect(preserved.status()).toBe(207);
  expect(await preserved.json()).toMatchObject({ deleted: true, cleanupPending: true, cleanupFailures: ["linkedStorage"] });
  expect(await readFile(replacedPath)).toEqual(replacement);
  expect(await readFile(path.join(node.root, dir, original))).toEqual(bytes);
});
