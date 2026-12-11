import { afterEach, describe, expect, it, vi } from "vitest";
import {
	getPending2faCookieName,
	getPending2faCookieNameForWrite,
	getSessionCookieName,
	getSessionCookieNameForWrite,
	getSessionSigningSecret,
} from "@/lib/auth/session";
import { getCsrfCookieName, getCsrfCookieNameForWrite } from "@/lib/auth/csrf";
import { requestPassesCsrfCheck } from "@/lib/auth/csrf-request";

afterEach(() => {
	vi.unstubAllEnvs();
	vi.restoreAllMocks();
});

describe("P2-4: AUTH_SESSION_SECRET production minimum strength", () => {
	it("rejects short or placeholder secrets in production and accepts strong 32+ byte secrets", () => {
		vi.stubEnv("NODE_ENV", "production");

		vi.stubEnv("AUTH_SESSION_SECRET", "short-secret");
		expect(() => getSessionSigningSecret()).toThrow(/at least 32 bytes/i);

		vi.stubEnv("AUTH_SESSION_SECRET", "REPLACE_WITH_A_VERY_LONG_PLACEHOLDER_SECRET_VALUE");
		expect(() => getSessionSigningSecret()).toThrow(/placeholder/i);

		vi.stubEnv("AUTH_SESSION_SECRET", "dev-only-session-secret-change-me-1234567890");
		expect(() => getSessionSigningSecret()).toThrow(/placeholder/i);

		const strong = "a1b2c3d4e5f60718293a4b5c6d7e8f90a1b2c3d4";
		vi.stubEnv("AUTH_SESSION_SECRET", strong);
		expect(getSessionSigningSecret()).toBe(strong);
	});
});

describe("P2-6: __Host- cookie prefix on HTTPS", () => {
	it("applies __Host- prefix on production HTTPS writes and keeps base names on HTTP", () => {
		vi.stubEnv("NODE_ENV", "production");
		vi.stubEnv("APP_SLUG", "vcontrolhub");
		vi.stubEnv("AUTH_SESSION_COOKIE_NAME", "");

		expect(getSessionCookieName()).toBe("vcontrolhub_session");
		expect(getSessionCookieNameForWrite(true)).toBe("__Host-vcontrolhub_session");
		expect(getSessionCookieNameForWrite(false)).toBe("vcontrolhub_session");

		expect(getPending2faCookieName()).toBe("vcontrolhub_pending_2fa");
		expect(getPending2faCookieNameForWrite(true)).toBe("__Host-vcontrolhub_pending_2fa");
		expect(getPending2faCookieNameForWrite(false)).toBe("vcontrolhub_pending_2fa");

		expect(getCsrfCookieName()).toBe("csrf_token");
		expect(getCsrfCookieNameForWrite(true)).toBe("__Host-csrf_token");
		expect(getCsrfCookieNameForWrite(false)).toBe("csrf_token");
	});

	it("prioritizes __Host-csrf_token over a subdomain-tossed legacy csrf_token", () => {
		const matchingHost = new Request("https://hub.example.test/api/test", {
			method: "POST",
			headers: {
				cookie: "csrf_token=evil-tossed; __Host-csrf_token=real-secret",
				"x-csrf-token": "real-secret",
			},
		});
		expect(requestPassesCsrfCheck(matchingHost)).toBe(true);

		const tossedAttack = new Request("https://hub.example.test/api/test", {
			method: "POST",
			headers: {
				cookie: "csrf_token=evil-tossed; __Host-csrf_token=real-secret",
				"x-csrf-token": "evil-tossed",
			},
		});
		expect(requestPassesCsrfCheck(tossedAttack)).toBe(false);
	});
});
