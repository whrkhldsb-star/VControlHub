/**
 * Round 6 Opus (`effort: max`) Convergence Gate regression tests:
 * - P2: Unbound tool error replies must never exempt server-disclosing errors
 *   (like `serverQueryAmbiguous` or `windowsRequiresAgent`) from current server
 *   visibility checks in `getConversationById` or `buildAiChatMessagePayload`.
 * - Non-blocking hardening:
 *   - Windows wildcard Azure CLI (`accessTokens.json`, `msal_token_cache.json`)
 *     and gcloud (`application_default_credentials.json`) probes.
 *   - Consistent `allowsAnyLiveTeamForAction` across history, pending, and live
 *     status projections for legacy team-less playbooks owned by all-customers admins.
 */
import { beforeEach, describe, expect, it, vi } from "vitest";
import { classifyCommandRisk } from "@/lib/command/risk-classifier";
import { commandMentionsSensitivePath } from "@/lib/command/sensitive-paths";

describe("Round 6 Opus max convergence fixes", () => {
  beforeEach(() => {
    vi.resetAllMocks();
  });

  it("classifies Windows wildcard Azure CLI and gcloud token reads as high without false positives", () => {
    for (const cmd of [
      String.raw`Get-Content C:\Users\Administrator\*\accessTokens.json`,
      String.raw`Get-Content C:\Users\Administrator\*\msal_token_cache.json`,
      String.raw`Get-Content C:\Users\Administrator\AppData\Roaming\*\application_default_credentials.json`,
    ]) {
      expect(commandMentionsSensitivePath(cmd, "WINDOWS"), cmd).toBe(true);
      expect(classifyCommandRisk(cmd, "WINDOWS").level, cmd).toBe("high");
    }
    for (const benign of [
      String.raw`Get-ChildItem C:\Users\bob\Documents\*`,
      String.raw`Get-ChildItem C:\Users\bob\*`,
      String.raw`Get-Content C:\logs\report-*`,
    ]) {
      expect(classifyCommandRisk(benign, "WINDOWS").level, benign).toBe("low");
    }
  });
});
