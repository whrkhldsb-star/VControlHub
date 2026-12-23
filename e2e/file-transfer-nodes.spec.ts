import { randomUUID } from "node:crypto";
import { mkdirSync } from "node:fs";
import { rm } from "node:fs/promises";
import path from "node:path";
import type { Page } from "@playwright/test";
import { prisma } from "../src/lib/db";
import { installDirectSession } from "./helpers/direct-session";
import { withFileFixture } from "./helpers/file-fixture";
import { childPath, requireTestDatabase } from "./helpers/test-database";
import { expect, test } from "./helpers/test";

test.use({ serviceWorkers: "block" });

async function openMore(page: Page, name: string) {
  const pattern = name.replace(/[.()]/g, "\\$&");
  await page.getByRole("button", { name: new RegExp(`^(?:更多操作|More actions) ${pattern}$`) }).first().click();
  const menu = page.getByRole("menu", { name: new RegExp(`(?:更多操作|More actions) ${pattern}`) });
  await expect(menu).toBeVisible();
  return menu;
}

/** A second LOCAL node of the seeded customer, in a folder of its own beside the seeded node's root. */
async function withSecondNode(run: (node: { id: string; name: string }) => Promise<void>) {
  await requireTestDatabase();
  const seeded = await prisma.storageNode.findUniqueOrThrow({ where: { id: "node_local_default" } });
  const storageRoot = process.env.STORAGE_ROOT;
  if (!storageRoot) throw Error("STORAGE_ROOT is required");
  const id = `qa-transfer-${randomUUID()}`;
  const basePath = childPath(path.resolve(storageRoot), id);
  mkdirSync(basePath, { recursive: true });
  const node = await prisma.storageNode.create({
    data: { id, name: `QA 归档 ${id.slice(-6)}`, driver: "LOCAL", basePath, teamId: seeded.teamId, healthStatus: "HEALTHY" },
  });
  try {
    await run(node);
  } finally {
    await prisma.fileEntry.deleteMany({ where: { storageNodeId: id } });
    await prisma.storageNode.deleteMany({ where: { id } });
    await rm(basePath, { recursive: true, force: true });
  }
}

test("copy to another storage node: the picker lists the writable nodes, and the file arrives there", async ({ page, context }, testInfo) => {
  test.setTimeout(180000);
  await installDirectSession(context);
  await page.goto("/files?nodeId=node_local_default");
  const csrf = (await context.cookies()).find((cookie) => cookie.name === "csrf_token")?.value;
  expect(csrf).toBeTruthy();
  await withSecondNode(async (target) => {
    await withFileFixture("enhanced", async (directory) => {
      const upload = await context.request.post("/api/storage/local", {
        headers: { "x-csrf-token": csrf! },
        multipart: {
          storageNodeId: "node_local_default",
          relativePath: `${directory}/source.txt`,
          file: { name: "source.txt", mimeType: "text/plain", buffer: Buffer.from("travels between nodes") },
        },
      });
      expect(upload.ok(), await upload.text()).toBe(true);
      await page.goto(`/files?nodeId=node_local_default&path=${directory}`);
      await (await openMore(page, "source.txt")).getByRole("menuitem", { name: /复制到…|Copy to…/i }).click();
      const dialog = page.getByRole("dialog", { name: /^(?:复制到|Copy to)$/i });
      const copyHere = dialog.getByRole("button", { name: /复制到此处|Copy here/i });
      // It opens where the file is, as a copy within the node always did.
      await expect(copyHere).toBeEnabled({ timeout: 20000 });
      await expect(dialog.getByRole("navigation", { name: /面包屑|Breadcrumb/i })).toContainText(directory);

      await dialog.getByRole("button", { name: /^(?:存储位置|Locations)$/ }).click();
      const current = dialog.getByRole("button", { name: /当前位置|You are here/ });
      await expect(current).toBeVisible();
      await expect(dialog.getByRole("listitem").first()).toContainText(/当前位置|You are here/);
      await expect(copyHere).toBeDisabled();
      await page.setViewportSize({ width: 390, height: 844 });
      expect(await dialog.evaluate((node) => node.scrollWidth <= node.clientWidth)).toBe(true);
      await page.screenshot({ path: testInfo.outputPath("transfer-locations-mobile.png") });
      await page.setViewportSize({ width: 1280, height: 720 });

      await dialog.getByRole("button", { name: new RegExp(target.name) }).click();
      await expect(dialog).toContainText(new RegExp(`(?:传到|through the platform to) ${target.name}`));
      await expect(copyHere).toBeEnabled({ timeout: 20000 });
      const queuedResponse = page.waitForResponse((response) => response.url().endsWith("/api/files/operations") && response.request().method() === "POST");
      await copyHere.click();
      const queued = await queuedResponse;
      expect(queued.status(), await queued.text()).toBe(202);
      expect(queued.request().postDataJSON()).toMatchObject({ action: "copy", targetNodeId: target.id, targetDir: "." });
      const job = await queued.json();
      await expect.poll(async () => {
        const data = await (await context.request.get("/api/files/operations")).json();
        return data.jobs.find((item: { id: string }) => item.id === job.id)?.status;
      }, { timeout: 90000, intervals: [500, 1000, 2000] }).toBe("COMPLETED");
      const copied = await context.request.get(`/api/storage/local?nodeId=${encodeURIComponent(target.id)}&path=source.txt`);
      expect(copied.status()).toBe(200);
      expect(await copied.text()).toBe("travels between nodes");
      await page.screenshot({ path: testInfo.outputPath("transfer-done-desktop.png") });
    });
  });
});
