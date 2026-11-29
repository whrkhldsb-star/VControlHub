import { isCrossSiteFormPost } from "@/lib/http/request-origin";
import { getPending2faCookieName, getSessionCookieName as getRuntimeSessionCookieName } from "@/lib/auth/session";
import { CSRF_COOKIE_NAME, CSRF_FAILURE_MESSAGE, CSRF_HEADER_NAME, HOST_CSRF_COOKIE_NAME, csrfTokensMatch } from "@/lib/auth/csrf-request";
import { BASE_SECURITY_HEADERS, STRICT_TRANSPORT_SECURITY } from "@/lib/http/security-headers";
import { isRequestHttps } from "@/lib/http/request-https";
import { canRouteValidateBearerToken } from "@/lib/auth/bearer-route-policy";
import { NextResponse } from "next/server";
import type { NextRequest } from "next/server";

/**
 * Global authentication guard + security headers middleware.
 *
 * Auth strategy:
 * - Public paths (login, static, API public endpoints) are allowed through.
 * - All other requests must carry a valid-looking session cookie.
 * - The middleware only checks cookie PRESENCE and basic format — full
 *   HMAC verification happens in each API route via requireSession().
 *   This two-layer approach ensures pages are never rendered for anonymous
 *   users while keeping the Edge-compatible middleware lightweight.
 */

// ── Public paths that skip auth ──────────────────────────────────
const SAFE_METHODS = new Set(["GET", "HEAD", "OPTIONS"]);
/** How the App Router marks a Server Function call, and where it reads a redirect answered to one. */
const SERVER_FUNCTION_HEADER = "next-action";
const SERVER_FUNCTION_REDIRECT_HEADER = "x-action-redirect";

const PUBLIC_PATHS_EXACT = new Set([
  "/login",
  "/login/verify-2fa",
  "/api/login",
  "/api/auth/2fa/verify-login",
  "/status",
  "/api/status",
  // The home page decides itself: signed-in users get the dashboard, visitors
  // the public status board when it is open, otherwise the login page.
  "/",
  // TR-033 PWA: service worker + manifest + offline fallback must be reachable
  // without an auth cookie. Browsers fetch them from <link rel="manifest"> /
  // <link rel="icon"> tags and the service worker scope, never with cookies.
  "/sw.js",
  "/manifest.webmanifest",
  "/offline",
]);

const PUBLIC_PATH_PREFIXES = [
  "/_next", // static assets
  // Public API endpoints. The trailing slash is the boundary: "/api/public" alone also matched
  // "/api/publication…" or "/api/public-keys", exempting a sibling route from the session and CSRF checks.
  "/api/public/",
  "/api/agent/", // outbound host agent (Bearer token verified by route)
  "/api/share/", // public share-token downloads (validated server-side)
  "/api/webdav/", // Basic/Bearer API token authentication is enforced by the DAV route.
  // ITSM inbound webhooks: no session cookie; HMAC signature verified in route.
  "/api/itsm/inbound/",
  "/favicon.ico",
  "/icon.png", // branding app icon (also reused as 512x512 PWA splash)
  "/icon-192x192.png", // PWA home-screen icon (TR-033)
  "/apple-icon.png",
  "/share/", // share token pages (validated server-side)
  // Public status board: node detail pages and read-only (GET) API. Each
  // route answers 404 unless the board is open and the node is published.
  "/status/",
  "/api/status/",
];

function isPublicPath(pathname: string, method = "GET"): boolean {
  if (PUBLIC_PATHS_EXACT.has(pathname)) return true;
  if (
    SAFE_METHODS.has(method.toUpperCase()) &&
    /^\/api\/images\/[^/]+\/file$/.test(pathname)
  ) {
    return true;
  }
  return PUBLIC_PATH_PREFIXES.some((p) => pathname.startsWith(p));
}

// ── Session cookie check ─────────────────────────────────────────
function getSessionCookieName(): string {
  return getRuntimeSessionCookieName();
}

function readHostOrBaseCookie(request: NextRequest, baseName: string): string | undefined {
  if (!baseName.startsWith("__Host-")) {
    const hostVal = request.cookies.get(`__Host-${baseName}`)?.value;
    if (hostVal) return hostVal;
  }
  return request.cookies.get(baseName)?.value;
}

function hasValidSessionCookie(request: NextRequest): boolean {
  const cookieName = getSessionCookieName();
  const token = readHostOrBaseCookie(request, cookieName);
  if (!token) return false;
  // Basic format check: base64url.encodedPayload.signature
  // Full HMAC verification happens server-side in requireSession()
  return token.includes(".") && token.length > 20;
}

// ── Security headers ─────────────────────────────────────────────
function addSecurityHeaders(
  response: NextResponse,
  request: NextRequest,
  nonce?: string,
): NextResponse {
  const headers = response.headers;

  // Clickjacking, MIME sniffing, referrer and permissions policy. The routes
  // outside this proxy's matcher add the same list themselves.
  for (const [name, value] of BASE_SECURITY_HEADERS) headers.set(name, value);

  // HSTS — only add when the request is already HTTPS (same left-most
  // X-Forwarded-Proto rule as the route handlers)
  if (isRequestHttps(request)) {
    headers.set("Strict-Transport-Security", STRICT_TRANSPORT_SECURITY);
  }

  // The page policy is for pages only. Next keeps a response header set here
  // and drops the route's own value for the same name, so on an API response
  // it replaced the `sandbox` policy the file routes put on user-uploaded
  // HTML and SVG (file preview, media, image bed, public shares): in
  // production those documents rendered on the application's own origin under
  // the page policy instead of in a sandbox. API routes that return user
  // content set their own policy; JSON and attachments need none.
  if (nonce && !isApiPath(request.nextUrl.pathname)) {
    headers.set("Content-Security-Policy", buildContentSecurityPolicy(nonce, request.headers.get("host")));
  }

  return response;
}

function isApiPath(pathname: string): boolean {
  return pathname === "/api" || pathname.startsWith("/api/");
}

/**
 * WebSockets the page may open: its own host only. A bare `ws:`/`wss:` lets any script that runs open a
 * socket to any host (a ready exfiltration channel); `'self'` already covers the same origin in current
 * browsers, and the explicit origin keeps older Safari working.
 */
function webSocketSources(host: string | null): string {
  if (!host || !/^(?:[a-z0-9.-]+|\[[0-9a-f:]+\])(?::\d{1,5})?$/i.test(host)) return "";
  return ` ws://${host} wss://${host}`;
}

/**
 * The browser Sentry SDK posts errors to its DSN's host. With connect-src limited to the page's own origin every
 * report was blocked once NEXT_PUBLIC_SENTRY_DSN was set, so front-end errors silently never arrived.
 */
export function sentryConnectSource(dsn: string | undefined = process.env.NEXT_PUBLIC_SENTRY_DSN): string {
  if (!dsn) return "";
  try {
    const url = new URL(dsn);
    return url.protocol === "https:" ? ` ${url.origin}` : "";
  } catch {
    return "";
  }
}

function buildContentSecurityPolicy(nonce: string, host: string | null) {
  return [
    "default-src 'self'",
    // challenges.cloudflare.com: the login form's Turnstile widget (script and iframe).
    `script-src 'self' 'nonce-${nonce}' 'strict-dynamic' https://cdn.jsdelivr.net https://static.cloudflareinsights.com https://challenges.cloudflare.com`,
    // Tailwind and several existing components still use inline style attributes.
    "style-src 'self' 'unsafe-inline' https://cdn.jsdelivr.net",
    // 2FA QR is a same-origin data: URL from /api/auth/2fa/setup (no third-party QR hosts).
    "img-src 'self' data: blob:",
    "font-src 'self' data: https://fonts.scalar.com",
    `connect-src 'self'${webSocketSources(host)}${sentryConnectSource()}`,
    "worker-src 'self' blob:",
    "media-src 'self' blob:",
    "frame-src 'self' https://challenges.cloudflare.com",
    "frame-ancestors 'self'",
    "object-src 'none'",
    "base-uri 'self'",
    "form-action 'self'",
  ].join("; ");
}

function formRequestNeedsDeclaredLength(request: NextRequest): boolean {
  if (SAFE_METHODS.has(request.method.toUpperCase())) return false;
  const contentType = request.headers.get("content-type")?.toLowerCase() ?? "";
  if (
    !contentType.includes("multipart/form-data") &&
    !contentType.includes("application/x-www-form-urlencoded")
  ) {
    return false;
  }
  const contentLength = request.headers.get("content-length");
  return !contentLength || !/^\d+$/.test(contentLength);
}

// ── The ended session, in words ─────────────────────────────────
const SESSION_ENDED_COPY = "apiCopy.not.authenticated.or.session.expired.b1714d99";
const SESSION_ENDED_FALLBACK = "Not authenticated or session expired";

/**
 * What a route says when it finds the session revoked (requireApiSession), in the language the request is
 * answered in. The proxy had an English sentence of its own, and it is the proxy that answers the usual case — the
 * cookie ran out while a page stayed open — so every button's toast on a Chinese page read "Not logged in or
 * session expired". Imported lazily, only for this answer; without the lookup the answer is still a 401.
 */
function sessionEndedMessage(request: NextRequest): Promise<string> {
  return Promise.all([import("@/lib/http/request-locale"), import("@/lib/i18n/dictionaries/api-copy")])
    .then(async ([{ requestLocale }, copy]) => copy[await requestLocale(request)][SESSION_ENDED_COPY] ?? SESSION_ENDED_FALLBACK)
    .catch(() => SESSION_ENDED_FALLBACK);
}

// ── Public status board gate ────────────────────────────────────
// Pages stream a 200 shell before they render (root loading.tsx), so a page
// can no longer set the status code. These two entry points are decided
// here instead, with one indexed query each (imported lazily, only for
// these paths): anonymous "/" gets a real 307 to the board or the sign-in
// page, and a node page that is not visible gets a real 404.
const PUBLIC_NODE_PAGE = /^\/status\/nodes\/([^/]+)$/;
/** No page exists here: rewriting to it renders the app's not-found page with status 404. */
export const PUBLIC_NODE_NOT_FOUND_PATH = "/status/__node-not-found";

function publicStatusGate(request: NextRequest, forwardedHeaders: Headers): Promise<NextResponse> | null {
  if (!SAFE_METHODS.has(request.method.toUpperCase())) return null;
  const { pathname, searchParams } = request.nextUrl;
  const passThrough = () => NextResponse.next({ request: { headers: forwardedHeaders } });
  if (pathname === "/" && !hasValidSessionCookie(request)) {
    return import("@/lib/public-status/gate")
      .then(({ isPublicBoardOpen }) => isPublicBoardOpen())
      .then((open) => {
        const target = request.nextUrl.clone();
        target.search = "";
        target.pathname = open ? "/status" : "/login";
        if (!open) target.searchParams.set("next", "/");
        return NextResponse.redirect(target);
      })
      // Without a database answer the page decides, as before.
      .catch(passThrough);
  }
  const node = PUBLIC_NODE_PAGE.exec(pathname);
  if (node) {
    // An administrator's guest preview of a closed board is decided by the page.
    if (searchParams.get("preview") === "1" && hasValidSessionCookie(request)) return null;
    return import("@/lib/public-status/gate")
      .then(({ isPublicNodeVisible }) => isPublicNodeVisible(node[1]!))
      .then((visible) => {
        if (visible) return passThrough();
        const target = request.nextUrl.clone();
        target.pathname = PUBLIC_NODE_NOT_FOUND_PATH;
        target.search = "";
        return NextResponse.rewrite(target, { request: { headers: forwardedHeaders } });
      })
      .catch(passThrough);
  }
  return null;
}

// ── Main middleware ───────────────────────────────────────────────
export function proxy(request: NextRequest) {
  const { pathname } = request.nextUrl;
  const nonce = process.env.NODE_ENV === "production"
    ? btoa(crypto.randomUUID())
    : undefined;
  const forwardedHeaders = new Headers(request.headers);
  forwardedHeaders.delete("x-vcontrolhub-protected-page");
  if (nonce) {
    forwardedHeaders.set("x-nonce", nonce);
    forwardedHeaders.set("Content-Security-Policy", buildContentSecurityPolicy(nonce, request.headers.get("host")));
  }
  const hasBearerToken =
    request.headers
      .get("authorization")
      ?.trim()
      .toLowerCase()
      .startsWith("bearer ") ?? false;
  const routeCanValidateBearerToken = hasBearerToken && canRouteValidateBearerToken(pathname, request.method);

  // request.formData() buffers multipart bodies before route-level file size
  // checks run. Require a valid declared length so chunked form requests
  // cannot bypass those preflight limits and exhaust server memory.
  if (formRequestNeedsDeclaredLength(request)) {
    return addSecurityHeaders(
      NextResponse.json({ error: "LENGTH_REQUIRED" }, { status: 411 }),
      request,
      nonce,
    );
  }

  // Login is public, but authenticated operators can still navigate there
  // (for example after changing default-page preferences) and should not see
  // the protected shell/sidebar behind the sign-in form. Server layouts read
  // request headers, so forward the marker on the request, not only the response.
  // /offline too: the service worker stores it for every later visitor of the browser, so it must never
  // carry one user's shell (name, roles, quick-service links).
  if (pathname === "/login" || pathname === "/login/verify-2fa" || pathname === "/offline") {
    forwardedHeaders.set("x-vcontrolhub-public-auth-page", "1");
    const response = NextResponse.next({
      request: { headers: forwardedHeaders },
    });
    return addSecurityHeaders(response, request, nonce);
  }

  const gated = publicStatusGate(request, forwardedHeaders);
  if (gated) return gated.then((response) => addSecurityHeaders(response, request, nonce));

  // 1) Allow public paths through
  if (isPublicPath(pathname, request.method)) {
    const response = NextResponse.next({ request: { headers: forwardedHeaders } });
    return addSecurityHeaders(response, request, nonce);
  }

  // The password stage sets only the pending cookie. Cancellation has no
  // double-submit token yet and requires positive browser origin evidence.
  if (pathname === "/api/auth/signout" && request.method === "POST"
    && !readHostOrBaseCookie(request, getSessionCookieName()) && readHostOrBaseCookie(request, getPending2faCookieName())) {
    const origin = request.headers.get("origin");
    const expectedProtocol = isRequestHttps(request) ? "https:" : "http:";
    let sameOrigin = request.headers.get("sec-fetch-site") === "same-origin";
    if (origin) {
      try { sameOrigin = new URL(origin).protocol === expectedProtocol; } catch { sameOrigin = false; }
    }
    if (!sameOrigin || isCrossSiteFormPost(request)) {
      return addSecurityHeaders(NextResponse.json({ error: CSRF_FAILURE_MESSAGE }, { status: 403 }), request, nonce);
    }
    return addSecurityHeaders(NextResponse.next({ request: { headers: forwardedHeaders } }), request, nonce);
  }

  // 2) Check session cookie for protected paths
  if (!hasValidSessionCookie(request) && !routeCanValidateBearerToken) {
    // API routes get 401, pages get redirected to login
    if (pathname.startsWith("/api/")) {
      return sessionEndedMessage(request).then((error) =>
        addSecurityHeaders(NextResponse.json({ error }, { status: 401 }), request, nonce),
      );
    }
    const loginUrl = request.nextUrl.clone();
    loginUrl.pathname = "/login";
    // Back to the same view after signing in: a folder link such as
    // /files?nodeId=…&path=… used to land on the page root (and its query
    // was left dangling on /login itself).
    loginUrl.search = "";
    loginUrl.searchParams.set("next", `${pathname}${request.nextUrl.search}`);
    // A Server Function call is a fetch to the page it was made from. It followed the 307, received the sign-in
    // page's HTML, and the router reported "An unexpected response was received from the server." inside the
    // dialog that had made the call — the session had ended and nothing said so. Answer as a redirect thrown
    // inside a Server Function is answered (next/dist/server/app-render/action-handler.js): not an HTTP
    // redirect, the target in this header. With no payload beside it the router loads the target as a page.
    if (request.method === "POST" && request.headers.has(SERVER_FUNCTION_HEADER)) {
      const answer = new NextResponse(null, { status: 200 });
      answer.headers.set(SERVER_FUNCTION_REDIRECT_HEADER, `${loginUrl.basePath}${loginUrl.pathname}${loginUrl.search};push`);
      return addSecurityHeaders(answer, request, nonce);
    }
    return addSecurityHeaders(NextResponse.redirect(loginUrl), request, nonce);
  }

  // 3) CSRF protection for state-changing API requests
  if (
    pathname.startsWith("/api/") &&
    !SAFE_METHODS.has(request.method.toUpperCase())
  ) {
    const csrfCookie =
      request.cookies.get(HOST_CSRF_COOKIE_NAME)?.value ??
      request.cookies.get(CSRF_COOKIE_NAME)?.value;
    const csrfHeader = request.headers.get(CSRF_HEADER_NAME);
    // Skip CSRF only for endpoints that issue the csrf cookie or run
    // pre-session (e.g. the login flow). /api/auth/signout intentionally
    // requires CSRF — the SignOutButton uses csrfFetch() so the header is
    // attached automatically. Removing /api/auth/signout from this list
    // closes a real CSRF surface (any third-party origin could otherwise
    // log a user out via a hidden <form action="/api/auth/signout">).
    if (
      pathname !== "/api/login" &&
      pathname !== "/api/auth/2fa/verify-login" &&
      !routeCanValidateBearerToken
    ) {
      // Constant-time compare — tokens are fixed-length hex from generateCsrfToken().
      if (!csrfTokensMatch(csrfCookie, csrfHeader)) {
        return addSecurityHeaders(
          NextResponse.json(
            { error: CSRF_FAILURE_MESSAGE },
            { status: 403 },
          ),
          request,
          nonce,
        );
      }
    }
  }

  // 4) Authenticated — pass through with security headers.
  // If a request reached a cookie-only route with an extra Bearer header (e.g. a
  // forged session cookie + CSRF pair paired with a scoped write token), strip
  // Authorization so the route guard authenticates the session cookie itself.
  if (hasBearerToken && !routeCanValidateBearerToken) {
    forwardedHeaders.delete("authorization");
  }
  if (SAFE_METHODS.has(request.method.toUpperCase()) && !pathname.startsWith("/api/")) {
    forwardedHeaders.set("x-vcontrolhub-protected-page", "1");
  }
  const response = NextResponse.next({ request: { headers: forwardedHeaders } });
  return addSecurityHeaders(response, request, nonce);
}

export const config = {
  // Match all paths except _next/static and _next/image (handled by PUBLIC_PATH_PREFIXES)
  matcher: [
    /*
     * Match all request paths except:
     * - _next/static (static files)
     * - _next/image (image optimization files)
     * - public folder assets (favicon, etc.)
     * - the two upload routes whose bodies are larger than Next lets through
     *   a proxy. For every request this proxy runs on, Next first buffers the
     *   body in memory and then hands the route only its first
     *   `proxyClientMaxBodySize` bytes (next.config.ts), without an error: a
     *   WebDAV PUT of a larger file was stored cut short and answered 201,
     *   and a larger upload from the SSH file panel failed. Both routes
     *   authenticate by themselves: WebDAV with its API token, the SFTP
     *   upload with the session and its own CSRF check
     *   (`requestPassesCsrfCheck`). A route added here must do the same.
     *
     * Next reads this value at build time, so it has to stay a literal.
     */
    "/((?!_next/static|_next/image|api/webdav(?:/|$)|api/servers/[^/]+/sftp/upload$).*)",
  ],
};
