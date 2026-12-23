import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";

import { followLiveOutput, readLiveOutput } from "../live-output";
import { localizePlatformNotices, PLATFORM_NOTICE } from "../platform-notices";
import { BoundedOutputCollector } from "../ssh-executor";

describe("what a running command has printed so far", () => {
  beforeEach(() => { vi.useFakeTimers(); });
  afterEach(() => { vi.useRealTimers(); });

  it("is stored every few seconds, only when there is more of it, and never after the command has ended", async () => {
    const stored: string[] = [];
    const stdout = new BoundedOutputCollector(1_000), stderr = new BoundedOutputCollector(1_000);
    const live = followLiveOutput(async (output) => { stored.push(output.stdout); });
    const print = (text: string) => { stdout.push(text); live.onOutput(() => readLiveOutput(stdout, stderr)); };

    print("tick 1\n"); print("tick 2\n");
    await vi.advanceTimersByTimeAsync(2_500);
    expect(stored).toEqual(["tick 1\ntick 2\n"]);
    await vi.advanceTimersByTimeAsync(10_000);
    expect(stored).toHaveLength(1);
    print("tick 3\n");
    await vi.advanceTimersByTimeAsync(2_500);
    expect(stored.at(-1)).toBe("tick 1\ntick 2\ntick 3\n");
    print("tick 4\n");
    await live.stop();
    print("tick 5\n");
    await vi.advanceTimersByTimeAsync(10_000);
    expect(stored).toHaveLength(2);
  });

  it("waits for a write that is under way, so the final result is stored after it", async () => {
    let release = () => {};
    const stdout = new BoundedOutputCollector(1_000), stderr = new BoundedOutputCollector(1_000);
    const live = followLiveOutput(() => new Promise<void>((resolve) => { release = resolve; }));
    stdout.push("half\n"); live.onOutput(() => readLiveOutput(stdout, stderr));
    await vi.advanceTimersByTimeAsync(2_500);
    let stopped = false;
    const stopping = live.stop().then(() => { stopped = true; });
    await vi.advanceTimersByTimeAsync(0);
    expect(stopped).toBe(false);
    release();
    await stopping;
    expect(stopped).toBe(true);
  });

  it("holds whole lines only: half a line could hold half a secret that no mask recognises", () => {
    const collector = new BoundedOutputCollector(10_000);
    collector.push("first line\nsecond line\nTOKEN=abc");
    expect(collector.recentLines(1_000)).toBe("first line\nsecond line\n");
    // Cut at the start as well: from the next whole line on.
    expect(collector.recentLines(15)).toBe("second line\n");
    expect(new BoundedOutputCollector(10).recentLines(5)).toBe("");
    const oneLine = new BoundedOutputCollector(10_000);
    oneLine.push(`${"x".repeat(100)}\n`);
    expect(oneLine.recentLines(20)).toBe("");
    // From inside a key block the mask would not know the lines for a key: they are left out up to the block's end.
    const key = new BoundedOutputCollector(10_000);
    const body = Array.from({ length: 20 }, (_, line) => `keyline${line}${"A".repeat(40)}`).join("\n");
    key.push(`start\n-----BEGIN OPENSSH PRIVATE KEY-----\n${body}\n`);
    expect(key.recentLines(200)).toBe("");
    key.push("-----END OPENSSH PRIVATE KEY-----\nafter the key\n");
    expect(key.recentLines(200)).toBe("after the key\n");
    expect(key.recentLines(5_000)).toMatch(/^start\n-----BEGIN[\s\S]*after the key\n$/);
    key.push(`${"later output\n".repeat(20)}`);
    expect(key.recentLines(60)).toBe("later output\n".repeat(4));
    // A progress bar redraws its line without ending it.
    const bar = new BoundedOutputCollector(1_000);
    bar.push("10%\r20%\r30");
    expect(bar.recentLines(100)).toBe("10%\r20%\r");
  });
});

describe("the platform's own sentences in a command's error output", () => {
  it("are said in the reader's language, the server's words left as they came", () => {
    const stored = `tick 3\n${PLATFORM_NOTICE.cancelled}\n${PLATFORM_NOTICE.mayStillRun}`;
    expect(localizePlatformNotices(stored, "zh")).toBe("tick 3\n命令已中止，SSH 连接已断开。\n只断开了平台这一侧的 SSH 连接，远端的进程可能还在运行：再次执行前请先检查。");
    expect(localizePlatformNotices(PLATFORM_NOTICE.timedOut(90_000), "zh")).toBe("命令运行超过 90 秒，已停止等待。");
    expect(localizePlatformNotices(PLATFORM_NOTICE.noAgent("win-1"), "en")).toContain("The Agent on win-1 is offline");
    expect(localizePlatformNotices(PLATFORM_NOTICE.cancelRequested(), "zh")).toBe("已请求取消。");
    expect(localizePlatformNotices(PLATFORM_NOTICE.cancelRequested("写错了目录"), "zh")).toBe("已请求取消，原因：写错了目录");
    expect(localizePlatformNotices("bash: foo: command not found", "zh")).toBe("bash: foo: command not found");
    expect(localizePlatformNotices(null, "zh")).toBeNull();
  });
});
