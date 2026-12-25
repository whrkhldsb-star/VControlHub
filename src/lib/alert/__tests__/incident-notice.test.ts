import { describe, expect, it, vi } from "vitest";

vi.mock("@/lib/db", () => ({ prisma: {} }));

import { browserT } from "@/lib/i18n/browser-translations";
import { localizeNotification, renderNotificationFallback } from "@/lib/notification/message";
import { incidentNotice } from "../incident-delivery";

const reader = (locale: "en" | "zh") => (key: string, vars?: Record<string, string | number>) => browserT(key, locale, vars);

describe("the notice of a fired alert", () => {
  it("[G1] writes the rule's condition as a sign in either language, as the rules page does", () => {
    const notice = incidentNotice("fired", { serverName: "web-1", ruleName: "CPU 使用率过高（≥ 90%）", metric: "cpu_usage", operator: "gte", threshold: 90, value: 95 });
    const row = { ...renderNotificationFallback(notice), messageCode: notice.code, messageParams: notice.params };

    expect(localizeNotification(row, reader("en")).message).toBe("CPU 使用率过高（≥ 90%）: now 95%, fires when ≥ 90%");
    expect(localizeNotification(row, reader("zh")).message).toBe("CPU 使用率过高（≥ 90%）：当前 95%，触发条件 ≥ 90%");
  });
});
