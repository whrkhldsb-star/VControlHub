import { apiCopy } from "@/lib/i18n/api-copy";
import type { NextResponse } from "next/server";
import { apiError } from "@/lib/http/api-error";
import type { Permission } from "./rbac";
import { sessionHasPermission } from "./authorization";
import { isSessionPayload, requireApiSession } from "./api-session";
import type { SessionPayload } from "./session";

/**
 * Require an authenticated API session that holds one of the permissions.
 *
 * Uses {@link requireApiSession} (JSON 401/403) — never the page
 * {@link requireSession} redirect helper — so API clients always get
 * machine-readable auth failures, including MUST_CHANGE_PASSWORD.
 */
export async function requireApiPermission(
  ...anyOf: Permission[]
): Promise<{ session: SessionPayload } | NextResponse> {
  const sessionOrResponse = await requireApiSession();
  if (!isSessionPayload(sessionOrResponse)) {
    return sessionOrResponse;
  }
  if (!anyOf.some((permission) => sessionHasPermission(sessionOrResponse, permission))) {
    return apiError({ code: "FORBIDDEN", message: apiCopy("apiCopy.insufficient.permissions.37e6815b"), status: 403 });
  }
  return { session: sessionOrResponse };
}
