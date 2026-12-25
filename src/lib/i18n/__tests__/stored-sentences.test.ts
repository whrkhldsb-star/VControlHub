// @vitest-environment node
import { readdirSync, readFileSync, statSync } from "node:fs";
import { join, relative } from "node:path";

import { describe, expect, it } from "vitest";

import { localizeStoredSentence, localizeStoredText } from "../stored-sentences";

/**
 * Background processes store what they did as text, in English literals or in the language of the moment.
 * A Chinese page showed "Stale PENDING job abandoned after 7d without claim" and an English page
 * "已派发命令请求 …，等待最终结果". The page now says them in its own language; the data is unchanged.
 */
describe("stored sentences", () => {
  it("says the platform's English literals in either language", () => {
    expect(localizeStoredSentence("Stale PENDING job abandoned after 7d without claim", "zh")).toBe("等待 7 天仍没有执行器领取，已取消");
    expect(localizeStoredSentence("Completed command request cmd_1", "zh")).toBe("命令请求 cmd_1 已完成");
    expect(localizeStoredSentence("Execution failed: command request cmd_1 ended as REJECTED", "zh")).toBe("执行失败：命令请求 cmd_1 的结果是“已拒绝”");
    expect(localizeStoredSentence("Execution failed: command request cmd_1 ended as REJECTED", "en")).toBe("Execution failed: command request cmd_1 ended as “rejected”");
    expect(localizeStoredSentence("Running DATABASE backup", "zh")).toBe("正在执行数据库备份");
    expect(localizeStoredSentence("Scanning nas-1 (2/5)", "zh")).toBe("正在扫描 nas-1（2/5）");
    expect(localizeStoredSentence("Installing jellyfin on default: pulling image and creating container", "zh")).toBe("正在 default 上安装 jellyfin：拉取镜像并创建容器");
    expect(localizeStoredSentence("Preparing to execute QuickService uninstall: jellyfin", "en")).toBe("Preparing to uninstall quick service jellyfin");
  });

  it("[F-14] says how a command's run ended, as its audit record kept it in English, in the reader's language", () => {
    expect(localizeStoredSentence("Background execution only completed 2/3 targets. Check the failed nodes’ logs.", "zh")).toBe("后台执行仅完成 2/3 台，请检查失败服务器的日志。");
    expect(localizeStoredSentence("Background execution completed 1/1 target.", "zh")).toBe("后台执行成功（1/1 台）。");
    expect(localizeStoredSentence("Background execution failed. No targets completed out of 3.", "zh")).toBe("后台执行失败，3 台目标均未完成。");
    expect(localizeStoredSentence("Rollout halted (Canary failed). Completed 0/4 targets and skipped 3.", "zh")).toMatch(/^滚动执行已中止（金丝雀执行失败），已完成 0\/4 台，跳过 3 台。$/);
    expect(localizeStoredSentence("Command background executor failed: worker crashed", "zh")).toBe("后台命令执行失败：worker crashed");
    expect(localizeStoredSentence("Background execution completed 2/2 targets.", "en")).toBe("Background execution completed 2/2 targets.");
  });

  it("[G-10] says how a playbook run ended, as its job kept it in English, in the reader's language", () => {
    expect(localizeStoredSentence("completed 1/3 steps, 1 failed", "zh")).toBe("完成了 1/3 步，1 步失败");
    expect(localizeStoredSentence("completed 3/3 steps", "zh")).toBe("完成了 3/3 步");
    expect(localizeStoredSentence("dry-run: 2/2 steps planned", "zh")).toBe("试运行：计划了 2/2 步");
    expect(localizeStoredSentence("completed 1/3 steps, 1 failed", "en")).toBe("Completed 1 of 3 steps, 1 failed");
  });

  it("says a dictionary sentence stored in one language in the other", () => {
    expect(localizeStoredSentence("已派发命令请求 cmd_1，等待最终结果", "en")).toBe("Dispatched command request cmd_1; awaiting the final result");
    expect(localizeStoredSentence("Backend executor heartbeat expired, re-queued", "zh")).toBe("后台执行器心跳超时，任务已重新入队");
  });

  it("says the sentence inside a sentence too", () => {
    expect(localizeStoredSentence("已作废：Stale PENDING backup abandoned after 24h without worker claim", "en")).toBe("Voided: no worker picked it up within 24 hours");
    expect(localizeStoredSentence("已作废：Stale PENDING backup abandoned after 24h without worker claim", "zh")).toBe("已作废：等待 24 小时仍没有执行器领取");
    expect(localizeStoredSentence("已跳过：创建者已无执行权限（command requester lacks command:execute permission）", "en"))
      .toBe("Skipped: the creator is no longer authorized to execute commands (the creator may not execute commands)");
    expect(localizeStoredSentence("Execution failed: Stale PENDING backup abandoned after timeout", "zh")).toBe("执行失败：等待超时仍没有执行器领取");
  });

  it("shows anything else as stored", () => {
    for (const text of ["rsync: connection refused", "SMTP failed", "50%", "执行失败：磁盘已满", "Execution timed out"]) {
      expect(localizeStoredSentence(text, "zh")).toBe(text);
      expect(localizeStoredSentence(text, "en")).toBe(text);
    }
    expect(localizeStoredSentence("Execution failed: disk full", "zh")).toBe("执行失败：disk full");
    expect(localizeStoredSentence("Syncing failed: connection reset", "zh")).toBe("Syncing failed: connection reset");
    expect(localizeStoredSentence("Syncing nas-1", "zh")).toBe("正在同步 nas-1");
    expect(localizeStoredText(null, "zh")).toBeNull();
    expect(localizeStoredText("", "zh")).toBe("");
  });
});

const LIB = join(process.cwd(), "src", "lib");

function sources(dir: string, out: string[] = []): string[] {
  for (const entry of readdirSync(dir)) {
    if (entry === "__tests__" || entry === "dictionaries") continue;
    const path = join(dir, entry);
    if (statSync(path).isDirectory()) sources(path, out);
    else if (/\.ts$/.test(entry) && !/\.test\.ts$/.test(entry)) out.push(path);
  }
  return out;
}

/** A new job progress written as a plain English literal must be added to the stored forms. */
describe("job progress the workers write", () => {
  const literals = sources(LIB).flatMap((file) =>
    [...readFileSync(file, "utf8").matchAll(/(?:\bprogress:\s*|\breportProgress\(\s*)"([^"]*[A-Za-z][^"]*)"/g)].map((match) => ({ file: relative(process.cwd(), file), text: match[1]! })),
  );

  it("is found where the test expects it", () => {
    expect(literals.length).toBeGreaterThanOrEqual(15);
  });

  it("is said in the reader's language", () => {
    const unknown = literals.filter(({ text }) => localizeStoredSentence(text, "zh") === text).map(({ file, text }) => `${file}: ${text}`);
    expect(unknown).toEqual([]);
  });
});
