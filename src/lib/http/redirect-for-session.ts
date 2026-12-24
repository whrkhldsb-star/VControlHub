"use client";

import { ApiError } from "@/lib/http/api-client-error";

/** Preserve the page session gate when an open form outlives the session that rendered it. */
export function redirectForSession(error: unknown, router: { push: (href: string) => void }, nextPath = "/") {
  if (!(error instanceof ApiError)) return false;
  if (error.status === 401) {
    router.push(`/login?next=${encodeURIComponent(nextPath)}`);
    return true;
  }
  if (error.status === 403 && error.body.code === "MUST_CHANGE_PASSWORD") {
    router.push("/account/password");
    return true;
  }
  return false;
}
