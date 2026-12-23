/**
 * src/lib/auth/server-session.ts
 *
 * Server-side `getCurrentSession()` helper used by Server Components (layout,
 * SidebarLoader, page guards). React's `cache()` deduplicates the verify
 * within a single request so multiple components that need the session don't
 * pay the HMAC cost twice.
 *
 * Returns `null` for unauthenticated / invalid sessions; callers decide
 * whether to redirect, render fallback, or build an empty `SessionGate`.
 */
import { cache } from "react";
import { cookies } from "next/headers";
import { AuthError } from "@/lib/errors";
import { currentRequestSeenFrom } from "./request-device";

import {
	getSessionCookieName,
	verifySessionToken,
	type SessionPayload,
} from "./session";

export const getCurrentSession = cache(async (): Promise<SessionPayload | null> => {
	const cookieStore = await cookies();
	const baseName = getSessionCookieName();
	const hostName = baseName.startsWith("__Host-") ? baseName : `__Host-${baseName}`;
	const sessionCookie = cookieStore.get(hostName) ?? cookieStore.get(baseName);
	if (!sessionCookie?.value) return null;
	try {
		return await verifySessionToken(sessionCookie.value, await currentRequestSeenFrom());
	} catch (error) {
		if (!(error instanceof AuthError)) throw error;
		return null;
	}
});
