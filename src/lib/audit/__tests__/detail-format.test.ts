import { describe, expect, it } from "vitest";

/**
 * Tests for the audit `detail` renderer.
 *
 * This exists because `String(value)` collapses every nested object to
 * "[object Object]", and audit details nest routinely — `{ mode: { from, to } }`
 * for a settings change, zod issue arrays, playbook step lists. Both the audit
 * table and the CSV export render through here, so a regression silently turns
 * the audit trail into rows that record that *something* changed without
 * recording what.
 */
import { t } from "@/lib/i18n/translations";
import { auditDetailEntries, describeAuditChanges, describeAuditDetailValue, formatAuditDetail, formatAuditDetailValue, summarizeAuditDetail } from "../detail-format";

describe("summarizeAuditDetail", () => {
  const zh = (key: string, vars?: Record<string, string | number>) => t(key, "zh", vars);
  const en = (key: string, vars?: Record<string, string | number>) => t(key, "en", vars);

  it("says in words what tells one record from the next, the telling fields first", () => {
    expect(summarizeAuditDetail({ ip: "127.0.0.1", username: "admin" }, { action: "server.update", t: zh })).toBe("用户名：admin、IP 地址：127.0.0.1");
    expect(summarizeAuditDetail({ storageNodeId: "node_1", entryId: "f_1", size: 5_242_880, entryName: "report.pdf", recycleBin: true }, { action: "server.update", t: en }))
      .toBe("File: report.pdf, Size: 5.0 MB, To the recycle bin: yes");
  });

  it("leaves ids, digests, what is unset and what has no name to the whole record", () => {
    expect(summarizeAuditDetail({ runId: "cmxyz4q5d00acnoml0i8qe69m", serverIds: ["a"], commandSha256: "ab", commandLength: 12, comment: null, dryRun: false, diff: { a: 1 }, somethingNew: 7 }, { action: "server.update", t: zh })).toBe("");
    expect(summarizeAuditDetail(null, { action: "server.update", t: zh })).toBe("");
  });

  it("[F-14] says who ran what where, and how a command's run ended, in the reader's language", () => {
    const submitted = { commandRequestId: "cmd_1", title: "清理", status: "APPROVED", riskLevel: "critical", serverNames: ["web-1", "web-2"], command: "rm -rf /srv/old", targetCount: 2 };
    expect(summarizeAuditDetail(submitted, { action: "command.submit", t: zh })).toBe("服务器：web-1、web-2、命令：rm -rf /srv/old、风险：严重、标题：清理、状态：已批准、目标数：2");
    const ran = { commandRequestId: "cmd_1", title: "清理", status: "FAILED", ending: "partial", completedCount: 2, totalCount: 3, skippedCount: 0, requesterId: "u1" };
    expect(summarizeAuditDetail(ran, { action: "command.execute.failed", t: en })).toMatch(/^2 of 3 servers succeeded, Title: 清理/);
    expect(summarizeAuditDetail(ran, { action: "command.execute.failed", t: zh })).toMatch(/^3 台服务器中 2 台成功、/);
    // A record from before the code: told by its status and numbers, its English sentence left out of the line.
    const old = { commandRequestId: "cmd_2", status: "COMPLETED", completedCount: 1, totalCount: 1, skippedCount: 0, summary: "Background execution completed 1/1 target." };
    expect(summarizeAuditDetail(old, { action: "command.execute.completed", t: en })).toBe("1 of 1 server succeeded");
    expect(describeAuditDetailValue({ action: "command.execute.failed", t: zh }, "ending", "partial")).toBe("部分成功");
  });

  it("names a command by the title every other page gives it, and leaves a title somebody typed", () => {
    const detail = { title: "Restart service: nginx.service" };
    for (const [t, title] of [[zh, "重启服务：nginx.service"], [en, "Restart service: nginx.service"]] as const) {
      expect(summarizeAuditDetail(detail, { action: "command.submit", t })).toContain(title);
      expect(describeAuditDetailValue({ action: "command.approve", t }, "title", detail.title)).toBe(title);
      expect(describeAuditDetailValue({ action: "ticket.create", t }, "title", detail.title)).toBe(detail.title);
    }
  });

  it("[F-14] says the codes a record keeps by their labels", () => {
    const reader = { action: "x.y", t: zh };
    expect(summarizeAuditDetail({ status: "CANCELLING" }, reader)).toBe("状态：正在取消");
    expect(summarizeAuditDetail({ type: "database" }, reader)).toBe("类型：数据库备份");
    expect(summarizeAuditDetail({ metric: "disk_usage" }, reader)).toBe("指标：磁盘使用率");
    expect(summarizeAuditDetail({ reason: "bad_password" }, reader)).toBe("原因：密码错误");
    // Text a person wrote stays as written.
    expect(summarizeAuditDetail({ reason: "例行维护" }, reader)).toBe("原因：例行维护");
    expect(describeAuditDetailValue(reader, "status", "APPROVED")).toBe("已批准");
  });

  it("reads a change list as sentences", () => {
    expect(summarizeAuditDetail({ serverId: "s1", changes: { description: { before: "old", after: "new" }, rdpPassword: { credential: "replaced" } } }, { action: "server.update", t: en }))
      .toBe("RDP password: replaced; Description: old → new");
  });
});

describe("formatAuditDetailValue", () => {
  it.each([
    ["a string", "a string"],
    [42, "42"],
    [0, "0"],
    [true, "true"],
    [false, "false"],
  ])("renders the scalar %s as-is", (value, expected) => {
    expect(formatAuditDetailValue(value)).toBe(expected);
  });

  it("distinguishes null from undefined instead of rendering both as empty", () => {
    expect(formatAuditDetailValue(null)).toBe("null");
    expect(formatAuditDetailValue(undefined)).toBe("undefined");
  });

  it("serialises a nested object to JSON rather than [object Object]", () => {
    expect(formatAuditDetailValue({ from: "a", to: "b" })).toBe('{"from":"a","to":"b"}');
  });

  it("serialises an array, including one of objects", () => {
    expect(formatAuditDetailValue([1, 2])).toBe("[1,2]");
    expect(formatAuditDetailValue([{ path: "x" }])).toBe('[{"path":"x"}]');
  });

  it("renders nested byte counts exactly in the audit table and CSV", () => {
    expect(formatAuditDetail({ sizes: [BigInt(5), { delta: BigInt("-9007199254740993") }] }))
      .toBe('sizes=[5,{"delta":"-9007199254740993"}]');
  });

  it("survives a circular structure instead of throwing inside the audit view", () => {
    // A DB row cannot be circular, but a caller can hand one straight in — and
    // a throw here would blank the whole audit page, not just one cell.
    const circular: Record<string, unknown> = { name: "x" };
    circular.self = circular;
    expect(() => formatAuditDetailValue(circular)).not.toThrow();
    // What JSON cannot take falls back to String().
    expect(formatAuditDetailValue(circular)).toBe("[object Object]");
  });

  it("keeps unicode readable rather than escaping it", () => {
    expect(formatAuditDetailValue({ note: "备份完成" })).toBe('{"note":"备份完成"}');
  });
});

describe("auditDetailEntries", () => {
  it("returns an empty list for a null or undefined detail", () => {
    expect(auditDetailEntries(null)).toEqual([]);
    expect(auditDetailEntries(undefined)).toEqual([]);
    expect(auditDetailEntries({})).toEqual([]);
  });

  it("emits one key=value fragment per field, preserving insertion order", () => {
    expect(auditDetailEntries({ serverId: "srv_1", ok: true })).toEqual(["serverId=srv_1", "ok=true"]);
  });

  it("renders a nested change record legibly", () => {
    expect(auditDetailEntries({ mode: { from: "recommendation", to: "autonomous" } })).toEqual([
      'mode={"from":"recommendation","to":"autonomous"}',
    ]);
  });
});

describe("formatAuditDetail", () => {
  it("joins the fragments with ', ' by default", () => {
    expect(formatAuditDetail({ a: 1, b: 2 })).toBe("a=1, b=2");
  });

  it("accepts a custom separator for the CSV export", () => {
    expect(formatAuditDetail({ a: 1, b: 2 }, " | ")).toBe("a=1 | b=2");
  });

  it("returns an empty string for an empty detail", () => {
    expect(formatAuditDetail(null)).toBe("");
    expect(formatAuditDetail({})).toBe("");
  });
});

describe("change lists in the viewer's language", () => {
  const reader = (locale: "zh" | "en", action = "server.update") =>
    ({ action, t: (key: string, vars?: Record<string, string | number>) => t(key, locale, vars) });
  const changes = {
    description: { before: "旧描述", after: "新描述" },
    managementMode: { before: "DIRECT", after: "AGENT" },
    rdpPassword: { credential: "replaced" },
    tags: { before: [], after: ["prod", "billing"] },
  };

  it("[U5-10] names each changed setting and each credential, credentials first, in both languages", () => {
    expect(describeAuditDetailValue(reader("zh"), "changes", changes)).toBe(
      "RDP 密码：已替换；描述：旧描述 → 新描述；管理方式：直连 → Agent；标签：（空） → prod、billing",
    );
    expect(describeAuditDetailValue(reader("en"), "changes", changes)).toBe(
      "RDP password: replaced; Description: 旧描述 → 新描述; Management mode: Direct → Agent; Tags: (empty) → prod, billing",
    );
    expect(describeAuditChanges({ password: { credential: "cleared" }, enabled: { before: true, after: false } }, reader("en").t))
      .toEqual(["SSH password: cleared", "Enabled: yes → no"]);
  });

  it("says when a save changed nothing, and marks a profile save recorded before changes were", () => {
    expect(describeAuditDetailValue(reader("en"), "changes", {})).toBe("No saved setting changed");
    expect(describeAuditDetailValue(reader("zh"), "fields", ["description", "rdpPassword"]))
      .toBe("当时只记录了表单提交的字段，未记录实际改动：描述、RDP 密码");
    // Another action's `fields`, or a `changes` value of another shape, reads as stored.
    expect(describeAuditDetailValue(reader("zh", "report.create"), "fields", ["a"])).toBe('["a"]');
    expect(describeAuditDetailValue(reader("zh"), "changes", { mode: { from: "a", to: "b" } })).toBe('{"mode":{"from":"a","to":"b"}}');
  });

  it("writes the change list into the one-line detail the table and the CSV show", () => {
    const detail = { serverId: "srv_1", name: "billing", operation: "recheck", changes: { rdpPassword: { credential: "replaced" } } };
    expect(formatAuditDetail(detail, "; ", reader("en")))
      .toBe("serverId=srv_1; name=billing; operation=Recheck the setup; changes=RDP password: replaced");
    expect(formatAuditDetail(detail, "; ")).toContain('changes={"rdpPassword":{"credential":"replaced"}}');
  });

  it("names the hidden features in the audit list, details and CSV in the reader's language", () => {
    const key = "navigation.hiddenPages";
    const detail = { keys: [key], changes: { [key]: { before: "", after: "/shares,/ai" } } };
    expect(summarizeAuditDetail(detail, reader("zh", "settings.update"))).toBe("导航中隐藏的功能：全部显示 → 分享链接、AI 助手");
    const csv = formatAuditDetail(detail, "; ", reader("en", "settings.update"));
    expect(csv).toContain("Hidden navigation features: All shown → Shares, AI assistant");
    expect(csv).not.toContain(key);
  });
});
