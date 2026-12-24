import { describe, expect, it } from "vitest";

import {
  createAnnouncementSchema,
  updateAnnouncementSchema,
} from "../schema";

describe("createAnnouncementSchema", () => {
  it("title 必填,content 必填", () => {
    expect(() => createAnnouncementSchema.parse({})).toThrow();
    expect(() => createAnnouncementSchema.parse({ title: "" })).toThrow();
  });

  it("type 仅允许 info/warning/urgent", () => {
    expect(() =>
      createAnnouncementSchema.parse({
        title: "t",
        content: "c",
        type: "nope",
      }),
    ).toThrow();
    const ok = createAnnouncementSchema.parse({ title: "t", content: "c", type: "warning" });
    expect(ok.type).toBe("warning");
  });

  it("expiresAt 接受 ISO datetime 字符串", () => {
    const ok = createAnnouncementSchema.parse({
      title: "t",
      content: "c",
      expiresAt: new Date(Date.now() + 86_400_000).toISOString(),
    });
    expect(typeof ok.expiresAt).toBe("string");
  });

  it("expiresAt 接受 null (清空)", () => {
    const ok = createAnnouncementSchema.parse({
      title: "t",
      content: "c",
      expiresAt: null,
    });
    expect(ok.expiresAt).toBeNull();
  });

  it("expiresAt 拒绝非 ISO 字符串", () => {
    expect(() =>
      createAnnouncementSchema.parse({
        title: "t",
        content: "c",
        expiresAt: "tomorrow",
      }),
    ).toThrow();
  });

  it("expiresAt 必须晚于 startsAt", () => {
    expect(() =>
      createAnnouncementSchema.parse({
        title: "t",
        content: "c",
        startsAt: "2026-12-31T12:00:00Z",
        expiresAt: "2026-12-31T00:00:00Z",
      }),
    ).toThrow();
    const ok = createAnnouncementSchema.parse({
      title: "t",
      content: "c",
      startsAt: "2026-12-31T00:00:00Z",
      expiresAt: "2026-12-31T12:00:00Z",
    });
    expect(ok.expiresAt).toBe("2026-12-31T12:00:00Z");
  });
});

describe("updateAnnouncementSchema", () => {
  it("至少一个更新字段", () => {
    expect(() => updateAnnouncementSchema.parse({ id: "x" })).toThrow();
  });

  it("id 必填", () => {
    expect(() => updateAnnouncementSchema.parse({ title: "x" })).toThrow();
  });

  it("合法 patch 通过", () => {
    const out = updateAnnouncementSchema.parse({ id: "x", published: true });
    expect(out).toEqual({ id: "x", published: true });
  });

  it("accepts a change of the start time alone", () => {
    // The service applies it; the "at least one field" check did not count it.
    const out = updateAnnouncementSchema.parse({ id: "x", startsAt: "2026-12-01T00:00:00Z" });
    expect(out).toEqual({ id: "x", startsAt: "2026-12-01T00:00:00Z" });
  });
});
