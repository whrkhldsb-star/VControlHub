// @vitest-environment node
import { describe, expect, it } from "vitest";
import { withApiCopyLocale } from "../api-copy";
import { localizeStoredSentence, localizeStoredText } from "../stored-sentences";
import { decodeStructuredMessage, encodeStructuredMessage, limitStoredMessage, localizeStructuredMessage } from "../structured-message";

describe("stored message envelopes", () => {
  it("round-trips string and numeric params and interpolates values exactly once", () => {
    const message = {
      code: "backend.stored.progress.scanNodeOf",
      params: { node: "备份 {total} \"west\"\n$&", index: 0, total: 7 },
    };
    const text = encodeStructuredMessage(message);
    expect(decodeStructuredMessage(text)).toEqual(message);
    expect(localizeStoredSentence(text, "zh")).toBe('正在扫描 备份 {total} "west"\n$&（0/7）');
    expect(localizeStoredSentence(text, "en")).toBe('Scanning 备份 {total} "west"\n$& (0/7)');
  });

  it("honors the request language and explicit overrides for messages without params", () => {
    const text = encodeStructuredMessage({ code: "backend.stored.progress.healthSignals" });
    expect(withApiCopyLocale("en", () => localizeStoredText(text))).toBe("Collecting system health signals");
    expect(withApiCopyLocale("en", () => localizeStoredText(text, "zh"))).toBe("正在收集系统健康信号");
  });

  it("resolves both job events and the service-only dictionary entries used by workers", () => {
    const event = encodeStructuredMessage({ code: "jobEventsDialog.message.claimed", params: { worker: "worker-9" } });
    expect(localizeStoredSentence(event, "zh")).toBe("后台执行器 worker-9 已认领任务");
    const recovery = encodeStructuredMessage({ code: "backend.job.executorHeartbeatExpiredRequeued" });
    expect(localizeStoredSentence(recovery, "en")).toBe("Backend executor heartbeat expired, re-queued");
  });

  it("keeps recognizing old literal, translated and nested rows, including mixed versions", () => {
    expect(localizeStoredSentence("Scanning nas-1 (2/5)", "zh")).toBe("正在扫描 nas-1（2/5）");
    expect(localizeStoredSentence("已派发命令请求 cmd_1，等待最终结果", "en"))
      .toBe("Dispatched command request cmd_1; awaiting the final result");
    const reason = encodeStructuredMessage({ code: "backend.stored.backupPendingTimeout" });
    expect(localizeStoredSentence(`Execution failed: ${reason}`, "zh")).toBe("执行失败：等待超时仍没有执行器领取");
    expect(localizeStoredSentence("Execution failed: Stale PENDING backup abandoned after timeout", "zh"))
      .toBe("执行失败：等待超时仍没有执行器领取");
    expect(localizeStoredText(null)).toBeNull();
    expect(localizeStoredText(undefined)).toBeNull();
    expect(localizeStoredText("")).toBe("");
  });

  it.each(["future.version.code", "constructor", "__proto__", "jobEventsDialog.title"])(
    "keeps an unknown code %s out of displayed text", (code) => {
      const message = { code, params: { id: "task-7" } };
      const text = encodeStructuredMessage(message);
      expect(decodeStructuredMessage(text)).toEqual(message);
      expect(localizeStructuredMessage(message, "en")).toBeNull();
      expect(localizeStoredSentence(text, "zh")).toBe("无法显示这条消息");
    },
  );

  it.each([
    '{"code":"backend.stored.progress.healthSignals"}',
    'vch:msg:2:{"code":"backend.stored.progress.healthSignals"}',
    'vch:msg:1:{"code":"backend.stored.progress.healthSignals"',
    "vch:msg:1:null",
    "vch:msg:1:[]",
    'vch:msg:1:{"code":42}',
    'vch:msg:1:{"code":" "}',
    'vch:msg:1:{"code":"backend.stored.progress.scanNode","params":null}',
    'vch:msg:1:{"code":"backend.stored.progress.scanNode","params":[]}',
    'vch:msg:1:{"code":"backend.stored.progress.scanNode","params":{"node":true}}',
    'vch:msg:1:{"code":"backend.stored.progress.scanNode","params":{"node":{"id":"bad"}}}',
    'vch:msg:1:{"code":"backend.stored.progress.scanNode","params":{"node":1e400}}',
  ])("leaves unmarked, malformed and unsupported input intact (%s)", (text) => {
    expect(decodeStructuredMessage(text)).toBeNull();
    expect(localizeStoredSentence(text, "en")).toBe(text);
  });

  it("limits escaped parameters without breaking the nested reason or changing a literal name", () => {
    const reason = encodeStructuredMessage({ code: "backend.stored.progress.scanNode", params: { node: '"\\😀'.repeat(2000) } });
    const text = encodeStructuredMessage({ code: "backend.stored.executionFailed", params: { message: reason } });
    const limited = limitStoredMessage(text, 500);
    expect(limited.length).toBeLessThanOrEqual(500);
    expect(localizeStoredSentence(limited, "zh")).toMatch(/^执行失败：正在扫描 "/);
    expect(localizeStoredSentence(limited, "en")).toMatch(/^Execution failed: Scanning "/);
    expect(localizeStoredSentence(limited, "en")).not.toContain("vch:msg:");
    expect(limitStoredMessage(limited, 500)).toBe(limited);
    expect(limitStoredMessage("x".repeat(2100))).toHaveLength(2000);
    const literal = encodeStructuredMessage({ code: "backend.stored.progress.scanNode", params: { node: "Running DATABASE backup" } });
    expect(localizeStoredSentence(literal, "zh")).toBe("正在扫描 Running DATABASE backup");
  });

  it("refuses to serialize non-finite numbers as JSON null", () => {
    expect(() => encodeStructuredMessage({ code: "progress", params: { percent: NaN } })).toThrow(TypeError);
  });
});
