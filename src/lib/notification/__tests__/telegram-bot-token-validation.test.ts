import { afterEach, describe, expect, it, vi } from "vitest";
import { SETTING_VALUE_SCHEMAS } from "@/lib/settings/schema";
import { itsmCredentialsSchema } from "@/lib/itsm/schema";
import { sendTelegramMessage } from "@/lib/settings/telegram-transport";
import { deliverOutbound } from "@/lib/itsm/adapters";

afterEach(() => {
  vi.unstubAllEnvs();
  vi.restoreAllMocks();
});

describe("P2-8: Telegram botToken validation prevents URL path/query injection", () => {
  it("rejects slash/query/fragment characters in settings & ITSM schemas", () => {
    const settingSchema = SETTING_VALUE_SCHEMAS["telegram.botToken"]!;
    expect(settingSchema.safeParse("123456:AAH_valid-Token_09").success).toBe(true);
    expect(settingSchema.safeParse("").success).toBe(true);
    for (const bad of ["123:abc/../../getMe?x=1", "123:abc#frag", "123:abc?foo=bar", "123:abc def"]) {
      expect(settingSchema.safeParse(bad).success, bad).toBe(false);
      expect(itsmCredentialsSchema.safeParse({ botToken: bad }).success, bad).toBe(false);
    }
  });

  it("refuses malicious botToken before making any network call in notification & ITSM adapters", async () => {
    const fetcher = vi.fn();
    vi.stubGlobal("fetch", fetcher);
    await expect(
      sendTelegramMessage("12345", "hello", { botToken: "123:abc/../getUpdates?x=1" }),
    ).rejects.toThrow();
    expect(fetcher).not.toHaveBeenCalled();

    const globalFetchSpy = vi.spyOn(globalThis, "fetch");
    const itsmResult = await deliverOutbound({
      provider: "telegram",
      config: { chatId: "12345" },
      credentials: { botToken: "123:abc/../getUpdates?x=1" },
      payload: {
        eventType: "alert",
        ticketId: "tkt_12345678",
        title: "Test",
        description: "Body",
        status: "OPEN",
        priority: "HIGH",
      },
    });
    expect(itsmResult.ok).toBe(false);
    expect(itsmResult.error).toMatch(/invalid/i);
    expect(fetcher).not.toHaveBeenCalled();
    expect(globalFetchSpy).not.toHaveBeenCalled();
  });
});
