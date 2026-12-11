import { describe, expect, it } from "vitest";
import {
  createUserSchema,
  updateUserSchema,
} from "../schema";

describe("createUserSchema", () => {
  it("合法 payload", () => {
    const out = createUserSchema.parse({
      username: "alice",
      password: "Secret123",
      account: { type: "customer", teamId: "team_1", identityTemplateId: "identity:viewer" },
    });
    expect(out.username).toBe("alice");
  });

  it("username 不足 2 字符拒绝", () => {
    expect(() =>
      createUserSchema.parse({ username: "a", password: "Secret123" }),
    ).toThrow();
  });

  it("username 含非法字符拒绝", () => {
    expect(() =>
      createUserSchema.parse({ username: "al ice", password: "Secret123" }),
    ).toThrow();
    expect(() =>
      createUserSchema.parse({ username: "al/ice", password: "Secret123" }),
    ).toThrow();
  });

  it("password 不足 6 字符拒绝", () => {
    expect(() =>
      createUserSchema.parse({ username: "alice", password: "123" }),
    ).toThrow();
  });

  it("缺少账号类型时拒绝", () => {
    expect(() => createUserSchema.parse({ username: "alice", password: "Secret123" })).toThrow();
  });
});

describe("updateUserSchema", () => {
  it("至少一个更新字段", () => {
    expect(() => updateUserSchema.parse({ userId: "u1" })).toThrow();
  });

  it("reset_password 必须带 newPassword", () => {
    expect(() =>
      updateUserSchema.parse({ userId: "u1", action: "reset_password" }),
    ).toThrow();
  });

  it("reset_password + newPassword 合法", () => {
    const out = updateUserSchema.parse({
      userId: "u1",
      action: "reset_password",
      newPassword: "NewSecret123",
    });
    expect(out.action).toBe("reset_password");
    expect(out.newPassword).toBe("NewSecret123");
  });

  it("不支持的 action 拒绝", () => {
    expect(() =>
      updateUserSchema.parse({ userId: "u1", action: "purge" }),
    ).toThrow();
  });
});
