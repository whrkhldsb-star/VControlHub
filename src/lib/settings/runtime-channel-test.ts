import type { TFn } from "@/lib/i18n/core";
import { isRecord } from "@/lib/type-guards";
import type { NotificationTestResult } from "./service";

// Only return known categories. The provider's message is separately redacted
// by the transport boundary and is only shown in the expandable details.
export function smtpTestFailureCode(error: unknown) {
  if (!isRecord(error)) return;
  switch (error.code) {
    case "EDNS":
      return error.originalCode === "ETIMEOUT" ? "dnsTimeout" : "dns";
    case "EAI_AGAIN":
    case "ENOTFOUND":
      return "dns";
    case "EAUTH":
    case "ENOAUTH":
      return "auth";
    case "ETLS":
    case "EREQUIRETLS":
      return "tls";
    case "ETIMEDOUT":
      return "timeout";
    case "EENVELOPE":
      return "envelope";
    case "ECONNECTION":
    case "ECONNREFUSED":
    case "ESOCKET":
      return "connection";
  }
}

type TestFeedback = { tone: "danger" | "warning" | "success"; text: string; detail?: string };

export function channelTestFeedback(answer: NotificationTestResult, t: TFn): TestFeedback {
  if (answer.error) {
    const reason = t(`settingsClient.channelTest.${answer.errorCode ?? "smtpFailed"}`);
    return { tone: "danger", text: t("settingsClient.channelTest.transportFailed", { reason }), detail: answer.error };
  }
  const separator = t("common.listSeparator");
  const targets = answer.delivered.join(separator);
  if (answer.ok) return { tone: "success", text: t("settingsClient.channelTest.sent", { targets }) };

  const details: string[] = [];
  const failed = answer.failed.map(({ target, reason, transport }) => {
    if (transport) details.push(t("settingsClient.channelTest.failedTarget", { target, reason }));
    return t("settingsClient.channelTest.failedTarget", {
      target, reason: transport ? t("settingsClient.channelTest.telegramFailed") : reason,
    });
  }).join(separator);
  const partial = answer.delivered.length > 0;
  return {
    tone: partial ? "warning" : "danger",
    text: t(partial ? "settingsClient.channelTest.partial" : "settingsClient.channelTest.allFailed", { targets, failed }),
    detail: details.join("\n"),
  };
}
