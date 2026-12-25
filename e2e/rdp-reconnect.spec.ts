import { randomUUID } from "node:crypto";
import { Client } from "pg";
import type { WebSocketRoute } from "@playwright/test";
import { installDirectSession } from "./helpers/direct-session";
import { GuacParser, instruction } from "../src/lib/rdp/protocol";
import { expect, test } from "./helpers/test";

test.use({ serviceWorkers: "block" });

/**
 * What a person sees when the connection to a remote desktop drops: the desktop is back by itself, its last picture in
 * sight meanwhile; and when Windows refuses the account then, why, and the way in. The page and the Guacamole client
 * are real; the gateway is a fixture, which records what it is told.
 */
test("a dropped desktop comes back by itself, and a locked account is unlocked where it is in the way", async ({ context, page }) => {
  test.setTimeout(90_000);
  const db = new Client({ connectionString: process.env.DATABASE_URL });
  await db.connect();
  const id = `rdp-reconnect-${randomUUID()}`;
  try {
    const account = await db.query('SELECT "currentTeamId" FROM "User" WHERE username = $1', [process.env.E2E_USER]);
    await db.query(`INSERT INTO servers (id,name,host,port,username,"rdpPassword",tags,enabled,"connectionType","operatingSystem","teamId","createdAt","updatedAt")
      VALUES ($1,$1,'192.0.2.1',3389,'fixture','unused',ARRAY[$1],true,'PASSWORD','WINDOWS',$2,NOW(),NOW())`, [id, account.rows[0].currentTeamId]);
    await installDirectSession(context);

    let locked = false;
    const connections: { socket: WebSocketRoute; said: string[] }[] = [];
    await page.route("**/api/auth/rdp-ticket", (route) => route.fulfill({ json: { token: "fixture-ticket", path: "/rdp" } }));
    await page.route(`**/api/servers/${id}/windows-account`, async (route) => {
      if (route.request().method() === "POST") { locked = false; await route.fulfill({ status: 201, json: { commandId: "fixture", waitsForApproval: false } }); return; }
      await route.fulfill({ json: { account: "fixture", state: locked ? "locked" : "usable", unlocksInSeconds: locked ? 480 : null, canUnlock: locked, failures: locked ? [{ from: "msedge.exe", local: true, count: 10 }] : [] } });
    });
    await page.routeWebSocket(/\/rdp(?:\?|$)/, (socket) => {
      const said: string[] = [];
      connections.push({ socket, said });
      const parser = new GuacParser((row) => { said.push(row[0]!); if (row[0] === "") socket.send(instruction(...row)); });
      socket.onMessage((data) => {
        if (data !== "fixture-ticket") { parser.feed(String(data)); return; }
        // Guacamole's first frame comes before Windows has answered, also when it is about to refuse.
        socket.send(instruction("", "$fixture") + instruction("size", "0", "800", "600") + instruction("rect", "0", "0", "0", "800", "600") + instruction("cfill", "14", "0", "0", "90", "158", "255") + instruction("sync", "1"));
        if (locked) socket.send(instruction("error", "Windows refused the login", "771"));
      });
    });

    await page.goto(`/servers/${id}/remote-desktop`, { waitUntil: "networkidle" });
    const desktop = page.getByTestId(`rdp-panel-${id}`);
    const picture = desktop.getByRole("group", { name: "远程桌面显示区域" }).locator("canvas").first();
    const connected = desktop.getByRole("status").filter({ hasText: "已连接" });
    await expect(connected).toBeVisible({ timeout: 30_000 });

    await connections[0]!.socket.close({ code: 1001 });
    await expect(desktop.getByTestId("rdp-overlay")).toContainText("正在重新连接");
    await expect(picture).toBeVisible();
    await expect(connected).toBeVisible();
    await expect(desktop.getByTestId("rdp-overlay")).toBeHidden();
    expect(connections).toHaveLength(2);
    // The page did not end the desktop it lost sight of.
    expect(connections[0]!.said).not.toContain("disconnect");

    locked = true;
    await connections[1]!.socket.close({ code: 1001 });
    const refused = desktop.getByTestId("rdp-refused-account");
    await expect(refused).toContainText("Windows 暂时锁定了账户 fixture", { timeout: 15_000 });
    await expect(refused).toContainText(/还有 0[78]:\d\d 自动解锁/);
    await expect(refused).toContainText("msedge.exe（10 次）");
    await refused.getByRole("button", { name: "解除锁定并连接" }).click();
    await expect(connected).toBeVisible({ timeout: 15_000 });
    await expect(refused).toBeHidden();
  } finally {
    await db.query("DELETE FROM servers WHERE id=$1", [id]);
    await db.end();
  }
});
