import { NextResponse } from "next/server";

import { config } from "@/lib/config/env";
import { AGENT_POLL_LIMIT, withRateLimit } from "@/lib/http/rate-limit-presets";
import { authenticateServerAgent, buildNativeWindowsAgentInstaller, buildWindowsAgentInstaller } from "@/lib/server/agent-service";
import { jsonResponse } from "@/lib/http/json-response";

export const dynamic = "force-dynamic";

/**
 * GET /api/agent/v1/bootstrap — authenticated installer download for a Windows
 * agent. The Bearer token doubles as the install credential (the same secret
 * the installed agent keeps polling with), so no session is involved. The
 * operator pastes the one-liner from the server page into an elevated
 * PowerShell on the Windows machine, which fetches this script: the native
 * installer for a unified credential, the script agent's installer for the
 * credential of a script install. Neither contains the credential: the
 * one-liner passes it to the installer as an argument. APP_BASE_URL (not the
 * request Host header) defines the poll endpoint embedded in the agent so
 * reverse-proxy schemes cannot downgrade it.
 */
// guardMode: bearer
export async function GET(request: Request) {
  // Same pre-auth rate limiting rationale as the poll endpoint: this is a
  // public prefix and each request performs a server lookup before the token
  // is verified.
  const rateLimit = await withRateLimit(request, AGENT_POLL_LIMIT);
  if (!rateLimit.allowed) {
    return jsonResponse(
      { error: "Rate limit exceeded" }, // api-copy-audit: allow -- stable machine protocol
      {
        status: 429,
        headers: { "Retry-After": String(Math.ceil(rateLimit.retryAfterMs / 1000)) },
      },
    );
  }
  const token = (request.headers.get("authorization") ?? "").replace(/^Bearer\s+/i, "");
  const agent = await authenticateServerAgent(token);
  if (!agent) return jsonResponse({ error: "Unauthorized agent" }, { status: 401 }); // api-copy-audit: allow -- stable machine protocol
  if (agent.operatingSystem !== "WINDOWS") {
    return jsonResponse({ error: "Bootstrap is only available for Windows agents" }, { status: 404 }); // api-copy-audit: allow -- stable machine protocol
  }
  const hubUrl = config.app.baseUrl;
  if (!hubUrl) return jsonResponse({ error: "Agent hub URL is not configured" }, { status: 503 }); // api-copy-audit: allow -- stable machine protocol
  const installer = /^vca_[^_]+_unified-/.test(token) ? buildNativeWindowsAgentInstaller(hubUrl) : buildWindowsAgentInstaller(hubUrl);
  if (installer === null) {
    return jsonResponse({ error: "No native Agent build is pinned for an HTTPS hub" }, { status: 503 }); // api-copy-audit: allow -- stable machine protocol
  }
  return new NextResponse(installer, {
    status: 200,
    headers: {
      "Content-Type": "text/plain; charset=utf-8",
      // A reply to a credential: no HTTP cache keeps it for a later request.
      "Cache-Control": "no-store",
    },
  });
}
