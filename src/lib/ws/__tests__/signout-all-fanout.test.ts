import { describe, expect, it } from "vitest";
import {
  ALL_SESSIONS_TOKEN_HASH,
  SESSION_SIGNOUT_MESSAGE_TYPE,
  deliverSessionSignout,
  onSessionSignout,
  readSessionSignout,
} from "@/lib/ws/session-signout";

describe("sign-out everywhere", () => {
  describe("R2-P2-4 & R3-P2-4: Sign-out-everywhere fan-out & closed-socket leak guard", () => {
    it("accepts and delivers the ALL_SESSIONS_TOKEN_HASH wildcard marker", () => {
      const msg = { type: SESSION_SIGNOUT_MESSAGE_TYPE, tokenHash: ALL_SESSIONS_TOKEN_HASH };
      expect(readSessionSignout(msg)).toBe(ALL_SESSIONS_TOKEN_HASH);
      const received: Array<[string, string]> = [];
      const detach = onSessionSignout((uid, hash) => received.push([uid, hash]));
      try {
        expect(deliverSessionSignout("user_42", msg)).toBe(true);
        expect(received).toEqual([["user_42", ALL_SESSIONS_TOKEN_HASH]]);
      } finally {
        detach();
      }
    });
  });
});
