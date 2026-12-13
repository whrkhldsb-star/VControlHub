import { describe, expect, it } from "vitest";

import { createItsmConnectionSchema } from "@/lib/itsm/schema";
import { isSchemaSentence, localizeSchemaMessage } from "@/lib/i18n/schema-copy";

function firstIssueMessage(input: unknown): string {
  const parsed = createItsmConnectionSchema.safeParse(input);
  expect(parsed.success).toBe(false);
  return parsed.success ? "" : parsed.error.issues[0]!.message;
}

describe("Round 3 Half-B: ITSM schema refusals are localized", () => {
  const base = { name: "hook", provider: "generic_webhook", direction: "outbound", credentials: {} };

  it.each([
    ["a forbidden header", { headers: { Cookie: "a=b" } }, "Invalid or forbidden custom header"],
    ["a CRLF header value", { headers: { "X-Test": "a\r\nInjected: 1" } }, "Invalid or forbidden custom header"],
    ["more than 20 headers", { headers: Object.fromEntries(Array.from({ length: 21 }, (_, i) => [`X-H${i}`, "v"])) }, "At most 20 custom headers are allowed"],
  ])("refuses %s with a catalogued sentence", (_label, extra, sentence) => {
    const message = firstIssueMessage({ ...base, config: { webhookUrl: "https://hooks.example.com/x", ...extra } });
    expect(message).toBe(sentence);
    expect(isSchemaSentence(message)).toBe(true);
    expect(localizeSchemaMessage(message, "zh")).toMatch(/[一-鿿]/);
    expect(localizeSchemaMessage(message, "en")).toBe(sentence);
  });

  it("localizes the Telegram bot token refusal", () => {
    const message = firstIssueMessage({ ...base, provider: "telegram", credentials: { botToken: "bad token!" }, config: { chatId: "1" } });
    expect(message).toBe("Invalid Telegram bot token");
    expect(localizeSchemaMessage(message, "zh")).toBe("Telegram 机器人令牌无效");
  });
});
