import { describe, expect, it } from "vitest";
import type { Aria2Status } from "@/lib/aria2/service";
import { localizeStoredSentence } from "@/lib/i18n/stored-sentences";
import { buildProgressText, isMagnetMetadata } from "../helpers";

const file = {
  index: "1", path: "[METADATA]" + "a".repeat(40), length: "0", completedLength: "0", selected: "true", uris: [],
};
const magnet: Aria2Status = {
  gid: "1234567890abcdef", status: "active", connections: "3", numSeeders: "0", files: [file],
  totalLength: "0", completedLength: "0", uploadLength: "0", downloadSpeed: "0", uploadSpeed: "0",
};

describe("magnet progress", () => {
  it("reports live connections without storing the metadata hash or display name", () => {
    const progress = buildProgressText(magnet);
    expect(progress).not.toContain(file.path);
    expect(localizeStoredSentence(progress, "zh")).toBe("正在获取磁链元数据，已连接 3 个对等端");
    expect(localizeStoredSentence(progress, "en")).toBe("Fetching magnet metadata · Connected peers: 3");

    const bittorrent = { announceList: [], comment: "", info: { name: "[METADATA]private-name" } };
    const starting = buildProgressText({ ...magnet, files: [], bittorrent, connections: "0" });
    expect(starting).not.toContain("private-name");
    expect(localizeStoredSentence(starting, "zh")).toContain("已连接 0 个对等端");
  });

  it("distinguishes an engine queue from a manual pause", () => {
    const waiting = buildProgressText({ ...magnet, status: "waiting" });
    expect(localizeStoredSentence(waiting, "zh")).toBe("等待下载引擎调度");
    expect(localizeStoredSentence(waiting, "en")).toBe("Waiting for a download slot");
    const paused = buildProgressText({ ...magnet, status: "paused" });
    expect(localizeStoredSentence(paused, "zh")).toContain("已暂停");
  });

  it("keeps actual content downloads with a similar filename on the byte progress display", () => {
    const bittorrent = { announceList: [], comment: "", info: { name: "content" } };
    const payload = { ...magnet, bittorrent, completedLength: "5", totalLength: "10" };
    expect(isMagnetMetadata(payload)).toBe(false);
    expect(localizeStoredSentence(buildProgressText(payload), "en")).toContain("50%");
    expect(isMagnetMetadata({ ...magnet, following: "abcdef1234567890" })).toBe(false);
    const uris = [{ uri: "https://example.org/file", status: "used" }];
    expect(isMagnetMetadata({ ...magnet, files: [{ ...file, uris }] })).toBe(false);
  });
});
