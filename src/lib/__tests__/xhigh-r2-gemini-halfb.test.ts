/**
 * Round 2 Half-Swap (Gemini reviewing Half B: Shards 4, 5, 6) regression tests.
 *
 * 1. ITSM custom headers schema rejects hop-by-hop/reserved headers (`Host`, `Cookie`,
 *    `Content-Length`), CRLF injection, and >20 headers.
 * 2. ITSM outbound delivery deduplicates `authorization`, `x-vcontrolhub-signature`, and
 *    `content-type` case-insensitively and strips reserved headers even for legacy stored configs.
 * 3. Telegram outbound deliveries (both ITSM adapter and alert notification channel) enforce
 *    `redirect: "error"` and bound response reads.
 */
import { readFileSync } from "node:fs";
import { beforeEach, describe, expect, it, vi } from "vitest";

const { fetchWebhookSafelyMock } = vi.hoisted(() => ({
  fetchWebhookSafelyMock: vi.fn(),
}));

vi.mock("@/lib/security/webhook-url", async (importOriginal) => ({
  ...(await importOriginal<typeof import("@/lib/security/webhook-url")>()),
  fetchWebhookSafely: fetchWebhookSafelyMock,
}));

import { createItsmConnectionSchema } from "@/lib/itsm/schema";
import { deliverOutbound } from "@/lib/itsm/adapters";
import { __clearDingTalkReplayCacheForTest, __testDingTalkReplay } from "@/lib/itsm/service-inbound";
import { sendTelegramMessage } from "@/lib/notification/telegram";

describe("Round 2 Half-B: ITSM & Telegram outbound hardening", () => {
  beforeEach(() => {
    vi.clearAllMocks();
  });

  it("rejects forbidden hop-by-hop headers, CRLF values, and >20 custom headers in ITSM schema", () => {
    const base = {
      name: "Ops hook",
      provider: "generic_webhook" as const,
      direction: "outbound" as const,
      config: { webhookUrl: "https://hooks.example.com/events" },
    };
    expect(createItsmConnectionSchema.safeParse({
      ...base,
      config: { ...base.config, headers: { "X-Custom": "ok" } },
    }).success).toBe(true);

    expect(createItsmConnectionSchema.safeParse({
      ...base,
      config: { ...base.config, headers: { Host: "evil.internal" } },
    }).success).toBe(false);

    expect(createItsmConnectionSchema.safeParse({
      ...base,
      config: { ...base.config, headers: { "X-Test": "line1\r\nX-Injected: 1" } },
    }).success).toBe(false);

    const tooMany = Object.fromEntries(Array.from({ length: 21 }, (_, i) => [`X-H-${i}`, "v"]));
    expect(createItsmConnectionSchema.safeParse({
      ...base,
      config: { ...base.config, headers: tooMany },
    }).success).toBe(false);
  });

  it("deduplicates lowercase authorization/signature/content-type and strips reserved headers on ITSM webhook delivery", async () => {
    fetchWebhookSafelyMock.mockResolvedValueOnce({
      ok: true,
      response: new Response("ok", { status: 200 }),
    });

    const res = await deliverOutbound({
      provider: "generic_webhook",
      config: {
        webhookUrl: "https://hooks.example.com/events",
        headers: {
          authorization: "Bearer spoof",
          "x-vcontrolhub-signature": "sha256=spoof",
          "content-type": "text/plain",
          host: "evil.internal",
          cookie: "session=stolen",
          "X-Trace": "keep-me",
        },
      },
      credentials: {
        accessToken: "real-token",
        webhookSecret: "real-secret",
      },
      payload: {
        eventId: "evt_1",
        eventType: "ticket.created",
        ticketId: "tkt_12345678",
        title: "Test",
        description: "Body",
        status: "OPEN",
        priority: "HIGH",
      },
    });

    expect(res.ok).toBe(true);
    const sentHeaders = fetchWebhookSafelyMock.mock.calls[0]?.[1]?.headers as Record<string, string>;
    expect(sentHeaders).toBeDefined();
    expect(Object.keys(sentHeaders).filter((k) => k.toLowerCase() === "authorization")).toEqual(["Authorization"]);
    expect(sentHeaders.Authorization).toBe("Bearer real-token");
    expect(Object.keys(sentHeaders).filter((k) => k.toLowerCase() === "x-vcontrolhub-signature")).toEqual(["X-VControlHub-Signature"]);
    expect(sentHeaders["X-VControlHub-Signature"]).toMatch(/^sha256=[a-f0-9]{64}$/);
    expect(sentHeaders["Content-Type"]).toBe("application/json");
    expect(Object.keys(sentHeaders).some((k) => k.toLowerCase() === "host" || k.toLowerCase() === "cookie")).toBe(false);
    expect(sentHeaders["X-Trace"]).toBe("keep-me");
  });

  it("sets redirect: error on Telegram alert delivery and bounds JSON reading", async () => {
    const fetcher = vi.fn(async () => new Response(JSON.stringify({ ok: true, result: { message_id: 42 } }), { status: 200 }));
    const res = await sendTelegramMessage("-100123", "hello", { botToken: "123456:ABC-DEF" }, fetcher as unknown as typeof fetch);
    expect(res).toEqual({ chatId: "-100123", messageId: 42 });
    expect(fetcher).toHaveBeenCalledWith(
      expect.stringContaining("https://api.telegram.org/bot"),
      expect.objectContaining({ redirect: "error", method: "POST" }),
    );
  });

  it("forwards non-secret SSH gateway probe env across runuser in smoke-test.sh and falls back to .env.local ports in deploy.sh", () => {
    const smoke = readFileSync("deploy/smoke-test.sh", "utf8");
    expect(smoke).toContain('SSH_WS_ALLOWED_ORIGINS="${SSH_WS_ALLOWED_ORIGINS:-}"');
    expect(smoke).toContain('runuser -u "${APP_USER:-vcontrolhub}" -- env "${probe_env[@]}" node "${SMOKE_APP_DIR}/scripts/check-ssh-gateway.mjs"');
    expect(smoke).toContain('env "${probe_env[@]}" node "${SMOKE_APP_DIR}/scripts/check-ssh-gateway.mjs"');
    expect(smoke).not.toMatch(/runuser -u[^\n]*-- node "\$\{SMOKE_APP_DIR\}\/scripts\/check-ssh-gateway\.mjs"/);

    const deploy = readFileSync("deploy.sh", "utf8");
    expect(deploy).toContain('SSH_WS_PORT="$(listen_setting "$APP_DIR/.env.local" SSH_WS_PORT)"');
    expect(deploy).toContain('SSH_WS_HOST="$(listen_setting "$APP_DIR/.env.local" SSH_WS_HOST)"');
    expect(deploy).not.toMatch(/runuser -u "\$APP_USER" -- env[\s\S]{0,300}SSH_WS_SECRET=/);
  });

  it("refuses new DingTalk fallback replay claims at capacity instead of evicting live markers", async () => {
    __clearDingTalkReplayCacheForTest();
    const rateLimitStoreMod = await import("@/lib/rate-limit-store");
    const spy = vi.spyOn(rateLimitStoreMod, "getRateLimitStore").mockReturnValue(
      {} as ReturnType<typeof rateLimitStoreMod.getRateLimitStore>,
    );
    try {
      const future = Date.now() + 60_000;
      for (let i = 0; i < __testDingTalkReplay.maxEntries; i++) {
        __testDingTalkReplay.map.set(`live-${i}`, future);
      }
      const headers = new Headers({ timestamp: String(Date.now()), sign: "sig-new" });
      const res = await __testDingTalkReplay.claim("conn-1", headers);
      expect(res.ok).toBe(false);
      expect(__testDingTalkReplay.map.has("live-0")).toBe(true);
      expect(__testDingTalkReplay.map.size).toBe(__testDingTalkReplay.maxEntries);

      // Once an entry expires, capacity reopens and the claim succeeds.
      __testDingTalkReplay.map.set("live-0", Date.now() - 1);
      const retry = await __testDingTalkReplay.claim("conn-1", headers);
      expect(retry).toEqual({ ok: true });
      expect(__testDingTalkReplay.map.has("live-0")).toBe(false);
    } finally {
      spy.mockRestore();
      __clearDingTalkReplayCacheForTest();
    }
  });
});
