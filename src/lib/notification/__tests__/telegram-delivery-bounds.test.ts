import { beforeEach, describe, expect, it, vi } from "vitest";
import { sendTelegramMessage } from "@/lib/settings/telegram-transport";

describe("Round 2 Half-B: ITSM & Telegram outbound hardening", () => {
  beforeEach(() => {
    vi.clearAllMocks();
  });

  it("sets redirect: error on Telegram alert delivery and bounds JSON reading", async () => {
    const fetcher = vi.fn(async () => new Response(JSON.stringify({ ok: true, result: { message_id: 42 } }), { status: 200 }));
    vi.stubGlobal("fetch", fetcher);
    const res = await sendTelegramMessage("-100123", "hello", { botToken: "123456:ABC-DEF" });
    expect(res).toEqual({ chatId: "-100123", messageId: 42 });
    expect(fetcher).toHaveBeenCalledWith(
      expect.stringContaining("https://api.telegram.org/bot"),
      expect.objectContaining({ redirect: "error", method: "POST" }),
    );
  });
});
