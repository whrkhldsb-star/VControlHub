import { describe, expect, it, vi } from "vitest";
import { encodeStructuredMessage } from "@/lib/i18n/structured-message";
import { localizeCommandLog } from "../execution-log-messages";
import { PLATFORM_NOTICE } from "../platform-notices";
import { withVisibleCommandLogs } from "../visibility";

const { findTargets, findLogs } = vi.hoisted(() => ({ findTargets: vi.fn(), findLogs: vi.fn() }));
vi.mock("@/lib/db", () => ({ prisma: { commandTarget: { findMany: findTargets }, executionLog: { findMany: findLogs } } }));
const { locale } = vi.hoisted(() => ({ locale: vi.fn() }));
vi.mock("@/lib/i18n/server-locale-cookie", () => ({ getServerLocale: locale }));

const request = { id: "request", teamId: "team" };
const visible = { commandRequestId: "request", serverId: "server" };

describe("visible execution log summaries", () => {
  it("uses localized status and halt labels in recovery records and handles a single completed target", () => {
    const recovered = encodeStructuredMessage({ code: "requestsPage.log.recoveredHalt", params: { status: "FAILED", reason: "OUTCOME_UNKNOWN" } });
    expect(localizeCommandLog(recovered, "zh")).toContain("失败（远程结果未知）");
    expect(localizeCommandLog(encodeStructuredMessage({ code: "requestsPage.log.all", params: { completed: 1, total: 1 } }), "en")).toContain("1/1 target.");
  });

  it("tells why the platform gave a target up in the reader's language too", () => {
    expect(localizeCommandLog(PLATFORM_NOTICE.noAgent("win-1"), "zh")).toBe("win-1 的 Agent 不在线；Windows 服务器没有 SSH 备用通道，命令没有执行。");
    expect(localizeCommandLog("Command dispatch denied: the creator may not execute commands", "zh")).toBe("命令没有发出：创建者没有执行命令的权限");
  });

  it("renders stored events in the viewer's language and shows any other text as stored", async () => {
    locale.mockResolvedValue("zh");
    findTargets.mockResolvedValue([visible]);
    const summary = encodeStructuredMessage({ code: "requestsPage.log.completed", params: { target: "北京钥匙机 (127.0.0.1:22)", exitCode: "0" } });
    const sentence = "Background SSH execution completed 1/1 targets.";
    const executionLogs = [
      { ...visible, summary, stdout: sentence },
      { ...visible, summary: encodeStructuredMessage({ code: "requestsPage.log.endpoint", params: { endpoint: "deploy@127.0.0.1:22" } }) },
      { serverId: null, summary: sentence },
    ];
    const [row] = await withVisibleCommandLogs([{ ...request, executionLogs }]);
    expect(row?.executionLogs).toMatchObject([
      { summary: "北京钥匙机 (127.0.0.1:22) 上的命令执行成功，退出码 0。", stdout: sentence },
      { summary: "已批准连接 deploy@127.0.0.1:22" },
      { summary: sentence },
    ]);
    expect(executionLogs[0]!.summary).toBe(summary);
  });

  it("renders a backfilled log only after applying target visibility, retaining unknown messages", async () => {
    findTargets.mockResolvedValue([visible]);
    const hidden = { serverId: "another-server", summary: "Private server" };
    const executionLogs = [hidden, hidden, hidden];
    const stored = encodeStructuredMessage({ code: "requestsPage.log.failed", params: { target: "db (host:22)", exitCode: 255 } });
    findLogs.mockResolvedValue([{ ...visible, summary: stored }, { ...visible, summary: "host: connect ECONNREFUSED" }]);
    for (const [language, expected] of [["zh", "db (host:22) 上的命令执行失败，退出码 255。"], ["en", "Command failed on db (host:22) with exit code 255."]]) {
      locale.mockResolvedValue(language);
      const [row] = await withVisibleCommandLogs([{ ...request, executionLogs }]);
      expect(row?.executionLogs.map(log => log.summary)).toEqual([expected, "host: connect ECONNREFUSED"]);
    }
  });
});
