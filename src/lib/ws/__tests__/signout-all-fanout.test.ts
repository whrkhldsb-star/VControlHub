import { readFileSync } from "node:fs";
import path from "node:path";
import { describe, expect, it } from "vitest";
import {
	ALL_SESSIONS_TOKEN_HASH,
	SESSION_SIGNOUT_MESSAGE_TYPE,
	deliverSessionSignout,
	onSessionSignout,
	readSessionSignout,
} from "@/lib/ws/session-signout";

const ROOT = path.resolve(__dirname, "../../../..");
const readRepoFile = (rel: string) => readFileSync(path.join(ROOT, rel), "utf8");

describe("Joint Audit R2 fixes (Opus 5.5 high + Gemini)", () => {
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

		it("broadcasts publishUserSignoutAll, handles wildcard in all WS layers, and guards closed SSH sockets", () => {
			expect(readRepoFile("src/app/api/auth/signout-all/route.ts")).toContain("publishUserSignoutAll");
			expect(readRepoFile("src/lib/ws/notification-ws.ts")).toContain("ALL_SESSIONS_TOKEN_HASH");
			expect(readRepoFile("src/lib/rdp/ws.ts")).toContain("ALL_SESSIONS_TOKEN_HASH");
			const sshProxy = readRepoFile("src/ssh-ws-proxy.ts");
			expect(sshProxy).toContain("ALL_SESSIONS_TOKEN_HASH");
			// Ensure userId is only attached to still-open tracked sockets (never re-inserting closed sockets)
			expect(sshProxy).toMatch(/if \(ws\.readyState !== WebSocket\.OPEN\) return;\r?\n\tconst trackedSocket = socketSessionHashes\.get\(ws\);/);
		});
	});
});
