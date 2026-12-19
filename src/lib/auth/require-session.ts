import { redirect } from "next/navigation";

import { sessionRecoveryGraceExpiresAt, type SessionPayload } from "@/lib/auth/session";
import { getCurrentSession } from "@/lib/auth/server-session";
import { safeRelativeRedirectPath } from "@/lib/http/redirect-path";

const PASSWORD_CHANGE_PATH = "/account/password";

export async function requireSession(nextPath = "/"): Promise<SessionPayload> {
  // Server Components cannot mutate cookies. Share the request-cached session
  // lookup with the layout/sidebar and let login replace invalid credentials.
  const session = await getCurrentSession();
  if (!session) {
    redirect(`/login?next=${encodeURIComponent(nextPath)}`);
  }

  // 强制初始/被重置用户先修改密码，再访问其他受保护页面，避免默认密码长期可用。
  if (session.mustChangePassword && nextPath !== PASSWORD_CHANGE_PATH
    && !(nextPath === "/account/security" && sessionRecoveryGraceExpiresAt(session))) {
    const target = safeRelativeRedirectPath(nextPath);
    const next = target === "/" || target.split(/[?#]/, 1)[0] === PASSWORD_CHANGE_PATH ? "" : `?next=${encodeURIComponent(target)}`;
    redirect(PASSWORD_CHANGE_PATH + next);
  }

  return session;
}
