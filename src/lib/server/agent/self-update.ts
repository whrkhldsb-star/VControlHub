import { config } from "@/lib/config/env";
import { AGENT_VERSION, isAgentOutdated } from "../agent-version";
import { buildAgentPython } from "./python";

/** Stands in for the token in a self-update template; the Agent puts its own back. */
export const AGENT_TOKEN_PLACEHOLDER = "__VCH_AGENT_TOKEN__";

// compat(remove by 2027-06-30): legacy script agent sunset
/**
 * The hub's Linux Agent build for an Agent that runs another one and can
 * install it (1.5.0 on), or null. Offered only on an idle poll, so no job is
 * running, and only when the Agent reached this hub at the address the build
 * would point it to: a changed hub address must not move every Agent at once
 * to an address their networks may not reach. An Agent that failed to install
 * this version says so and is left alone until it asks again.
 */
export function agentSelfUpdateFor(report: {
  version?: string;
  capabilities?: string[];
  updateFailed?: string;
  requestHost?: string | null;
}): { version: string; script: string } | null {
  if (!report.capabilities?.includes("self-update")) return null;
  if (!isAgentOutdated(report.version) || report.updateFailed === AGENT_VERSION) return null;
  const hubUrl = config.app.baseUrl;
  if (!hubUrl) return null;
  const parsed = new URL(hubUrl);
  if (parsed.protocol !== "https:" && parsed.hostname !== "localhost" && parsed.hostname !== "127.0.0.1") return null;
  const requestHostname = report.requestHost?.split(",")[0]?.trim().toLowerCase().replace(/:\d+$/, "");
  if (!requestHostname || requestHostname !== parsed.hostname.toLowerCase()) return null;
  return {
    version: AGENT_VERSION,
    script: Buffer.from(buildAgentPython(hubUrl, AGENT_TOKEN_PLACEHOLDER)).toString("base64"),
  };
}
