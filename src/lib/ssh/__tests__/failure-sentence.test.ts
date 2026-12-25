import { describe, expect, it } from "vitest";

import { describeSshFailure } from "../failure-sentence";

describe("describeSshFailure", () => {
  it.each([
    ["All configured authentication methods failed", /登录被拒绝/, /login was refused/],
    ["Timed out while waiting for handshake", /超时/, /in time/],
    ["connect ECONNREFUSED 192.0.2.4:22", /连不上/, /cannot be reached/],
    ["SSH connection closed before handshake completed", /连不上/, /cannot be reached/],
    ["Host denied (verification failed)", /指纹/, /fingerprint/],
  ])("says %s in words, with the next step", (detail, zh, en) => {
    expect(describeSshFailure(detail, "zh")).toMatch(zh);
    expect(describeSshFailure(detail, "en")).toMatch(en);
  });

  it("leaves a failure it does not know in its own words", () => {
    expect(describeSshFailure("sudo: a password is required", "zh")).toBe("sudo: a password is required");
  });
});
