import { describe, expect, it } from "vitest";
import { isProtectedLoginControlPath } from "@/lib/ssh/sftp-access-control";

describe("Round 14 full-system audit regressions", () => {
	it("blocks mutating protected login-control ancestors and Windows trailing-dot/8.3 aliases", () => {
		// .config is an ancestor of .config/systemd and .config/autostart, so mutating/deleting it is blocked.
		expect(isProtectedLoginControlPath("/home/ubuntu/.config", "/home/ubuntu", false)).toBe(true);
		expect(isProtectedLoginControlPath("/home/ubuntu/.config/systemd", "/home/ubuntu", false)).toBe(true);
		expect(isProtectedLoginControlPath("/home/ubuntu/projects/app", "/home/ubuntu", false)).toBe(false);

		// Windows NTFS trailing dots/spaces and 8.3 short-name segments
		expect(isProtectedLoginControlPath("C:/Users/alice/.ssh./authorized_keys", "C:/Users/alice", true)).toBe(true);
		expect(isProtectedLoginControlPath("C:/Users/alice/.bashrc .", "C:/Users/alice", true)).toBe(true);
		expect(isProtectedLoginControlPath("C:/Users/alice/BASHRC~1", "C:/Users/alice", true)).toBe(true);
	});
});
