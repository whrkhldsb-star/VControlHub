import { createServer } from "node:http";
import type { AddressInfo } from "node:net";
import { test, expect, prisma, csrf, responseFor } from "./helpers/local-journey";
import { encrypt } from "../src/lib/crypto/service";

test("Manual, Auto, expiring and renewed Full auto grants and legacy plans", async ({ lab }) => {
  const teamId = await lab.team("ai");
  const user = await lab.actor(teamId, "admin"); // Full auto is a platform-only grant.
  for (const [key, value] of [["ai.maxAutomationMode", "full_auto"], ["ai.maxFullAutoTtlMinutes", "120"]] as const) {
    const old = await prisma.setting.findUnique({ where: { key } });
    await prisma.setting.upsert({ where: { key }, create: { key, value }, update: { value } });
    lab.defer(() => old ? prisma.setting.update({ where: { key }, data: { value: old.value, updatedAt: old.updatedAt, updatedBy: old.updatedBy } }) : prisma.setting.deleteMany({ where: { key } }));
  }
  // Only the provider is a double. Inspect the mode sent by the production chat handler, not a browser clock.
  // Start the disposable app with AI_PROVIDER_PRIVATE_HOSTS=127.0.0.1.
  const observed: string[] = [];
  const providerServer = createServer(async (req, res) => {
    if (req.method !== "POST" || req.url !== `/${lab.key}/v1/chat/completions`) { res.writeHead(404).end(); return; }
    const chunks: Buffer[] = [];
    for await (const chunk of req) chunks.push(Buffer.from(chunk));
    const { messages } = JSON.parse(Buffer.concat(chunks).toString()) as { messages: { role: string; content: string }[] };
    const prompt = messages.find(m => m.role === "system" && typeof m.content === "string" && m.content.includes("Execution mode is "));
    if (prompt) observed.push(/Execution mode is (\w+)/.exec(prompt.content)?.[1] ?? "unknown");
    res.writeHead(200, { "Content-Type": "text/event-stream" });
    res.end('data: {"choices":[{"index":0,"delta":{"role":"assistant","content":"Mode observed."},"finish_reason":null}]}\n\ndata: {"choices":[{"index":0,"delta":{},"finish_reason":"stop"}]}\n\ndata: [DONE]\n\n');
  });
  await new Promise<void>((resolve, reject) => providerServer.once("error", reject).listen(0, "127.0.0.1", resolve));
  lab.defer(() => new Promise<void>((resolve, reject) => { providerServer.close(err => err ? reject(err) : resolve()); providerServer.closeAllConnections(); }));
  const baseUrl = `http://127.0.0.1:${(providerServer.address() as AddressInfo).port}/${lab.key}/v1`;
  const provider = await prisma.aiProvider.create({ data: { name: lab.key, apiKey: encrypt("unused"), createdBy: user, baseUrl, defaultModel: "fixture" } });
  const conversation = (automationMode: "ASSISTED" | "PLAN_ONLY", createdBy = user) => prisma.aiConversation.create({ data: { title: lab.key, providerId: provider.id, model: "fixture", teamId, createdBy, hostingEnabled: true, automationMode } });
  const { id } = await conversation("ASSISTED");
  const ctx = await lab.context(user), page = await lab.page(ctx, `/ai?c=${id}`);
  const mode = (m: string) => page.locator(`[data-ai-composer-toolbar] [data-mode="${m}"]`);
  const writes: string[] = [];
  page.on("request", r => { if (r.method() === "PATCH" && new URL(r.url()).pathname === `/api/ai/conversations/${id}`) writes.push(r.postDataJSON().automationMode); });
  await expect(mode("ASSISTED")).toHaveAttribute("aria-pressed", "true");
  await mode("AUTO").click();
  await expect(mode("AUTO")).toHaveAttribute("aria-pressed", "true");
  const dialog = page.locator("[data-full-auto-dialog]");
  await mode("FULL_AUTO").click();
  await dialog.getByRole("button", { name: "Cancel" }).click();
  expect(writes).toEqual(["AUTO"]);
  const grant = async (minutes: number) => {
    await mode("FULL_AUTO").click();
    expect(await dialog.locator("[data-ttl-minutes]").evaluateAll(nodes => nodes.map(n => Number(n.getAttribute("data-ttl-minutes"))))).toEqual([30, 120]);
    await dialog.locator(`[data-ttl-minutes="${minutes}"]`).click();
    const reply = responseFor(page, `/api/ai/conversations/${id}`, "PATCH");
    await dialog.getByRole("button", { name: /Turn on for/i }).click();
    const response = await reply;
    expect(response.status()).toBe(200);
    const { conversation: conv } = await response.json();
    expect(conv).toMatchObject({ id, automationMode: "FULL_AUTO", hostingEnabled: true });
    expect(Math.abs(Date.parse(conv.automationModeExpiresAt) - Date.parse(response.headers().date!) - minutes * 60_000)).toBeLessThan(3000);
  };
  await grant(30);
  await page.reload();
  await expect(mode("FULL_AUTO")).toHaveAttribute("aria-pressed", "true");
  await grant(120);
  const checkServerMode = async (expected: string) => {
    const before = observed.length;
    const reply = await ctx.request.post("/api/ai/chat", { headers: await csrf(ctx), data: { conversationId: id, content: `Check ${before}` } });
    expect(reply.status()).toBe(200);
    expect(await reply.text()).toContain("Mode observed.");
    expect(observed.slice(before)).toEqual([expected]);
  };
  await checkServerMode("FULL_AUTO");
  expect(await prisma.auditLog.count({ where: { actorId: user, action: "ai.conversation.mode_change", detail: { path: ["automationMode"], equals: "FULL_AUTO" } } })).toBe(2);
  await prisma.aiConversation.update({ where: { id }, data: { automationModeExpiresAt: new Date(Date.now() - 60_000) } });
  await page.reload();
  await expect(mode("FULL_AUTO")).toHaveAttribute("aria-pressed", "true");
  await expect(page.locator('[data-effective-mode="ASSISTED"]:visible')).not.toHaveCount(0);
  await checkServerMode("ASSISTED");
  await mode("ASSISTED").click();
  await expect(mode("ASSISTED")).toHaveAttribute("aria-pressed", "true");
  const legacy = await conversation("PLAN_ONLY");
  await page.goto(`/ai?c=${legacy.id}`);
  await expect(page.locator("[data-ai-composer-toolbar] [data-legacy-plan]")).toBeVisible();
  await expect(mode("ASSISTED")).toHaveAttribute("aria-pressed", "true");
  await mode("ASSISTED").click();
  await expect(page.locator("[data-legacy-plan]")).toHaveCount(0);
  expect((await prisma.aiConversation.findUniqueOrThrow({ where: { id: legacy.id } })).automationMode).toBe("ASSISTED");
  const denied = await lab.actor(teamId, ["ai:chat"]);
  const limitedId = (await conversation("ASSISTED", denied)).id;
  const limited = await lab.page(await lab.context(denied), `/ai?c=${limitedId}`);
  const locked = limited.locator("[data-ai-composer-toolbar] [data-mode=FULL_AUTO]");
  await expect(locked).toHaveAttribute("aria-disabled", "true");
  await locked.focus();
  await locked.press("Enter");
  await expect(limited.locator("[data-full-auto-dialog]")).toHaveCount(0);
  expect(await prisma.auditLog.count({ where: { actorId: denied, action: "ai.conversation.mode_change" } })).toBe(0);
});
