import { beforeEach, describe, expect, it, vi } from "vitest";
import type { Locale } from "@/lib/i18n/core";
import { localizeStoredSentence } from "@/lib/i18n/stored-sentences";
import { encodeStructuredMessage } from "@/lib/i18n/structured-message";

const { prismaMock, writeAuditLog, reader } = vi.hoisted(() => ({
  prismaMock: { quickService: { findMany: vi.fn() } },
  writeAuditLog: vi.fn(async (_entry: { detail: Record<string, unknown> }) => undefined),
  reader: { locale: "zh" as "zh" | "en" },
}));
vi.mock("@/lib/db", () => ({ prisma: prismaMock }));
vi.mock("@/lib/auth/audit-log", () => ({ writeAuditLog }));
vi.mock("@/lib/i18n/server-locale-cookie", async (original) => ({ ...await original<object>(), getServerLocale: async () => reader.locale }));

import { dockerGuidance, storedDockerGuidance } from "@/lib/docker/diagnostics";
import { listQuickServices } from "../service";
import { writeQuickServiceAudit } from "../service-audit";

const exited = encodeStructuredMessage({ code: "backend.quick-service.containerNotRunningAfterStart", params: { name: "qs-demo", status: "exited" } });
const updateFailed = encodeStructuredMessage({ code: "backend.quick-service.updateFailedWithMessage", params: { message: exited } });

describe("why an operation on a service failed", () => {
  beforeEach(() => { vi.clearAllMocks(); });

  it.each<[Locale, string]>([
    ["zh", "更新失败：容器 qs-demo 启动后状态为 exited，没有在运行"],
    ["en", "Update failed: container qs-demo is exited after start, not running"],
  ])("stands on the card in the reader's language (%s), beside Docker's own words", async (locale, words) => {
    reader.locale = locale;
    prismaMock.quickService.findMany.mockResolvedValue([
      { id: "1", slug: "demo", error: updateFailed },
      { id: "2", slug: "other", error: "Error response from daemon: manifest unknown" },
      { id: "3", slug: "fine", error: null },
    ]);
    expect((await listQuickServices()).map((service) => service.error)).toEqual([words, "Error response from daemon: manifest unknown", null]);
  });

  it("is kept in the audit log in words, and a long output not whole", async () => {
    await writeQuickServiceAudit({
      action: "update", slug: "demo", status: "failed",
      detail: { error: exited }, diff: { before: { status: "running", error: "x".repeat(900) }, after: { status: "error", error: updateFailed } },
    });
    const { detail } = writeAuditLog.mock.calls[0]![0];
    expect(detail).toMatchObject({ error: "容器 qs-demo 启动后状态为 exited，没有在运行", diff: { after: { status: "error", error: "更新失败：容器 qs-demo 启动后状态为 exited，没有在运行" } } });
    expect((detail.diff as { before: { error: string } }).before.error).toHaveLength(500);
  });

  it("says what is wrong with Docker as the page does, whoever reads it", async () => {
    for (const [issue, remote] of [["client", true], ["ssh", true], ["permission", false], ["daemon", false], ["curl", true]] as const) {
      const stored = storedDockerGuidance(issue, remote);
      reader.locale = "en";
      const { message, installHint } = await dockerGuidance(issue, remote);
      expect(localizeStoredSentence(stored, "en")).toBe(`${message}. ${installHint}`);
      expect(localizeStoredSentence(stored, "zh")).toMatch(/^[^。]*Docker[^。]*。[^。].*。$/);
    }
  });
});
