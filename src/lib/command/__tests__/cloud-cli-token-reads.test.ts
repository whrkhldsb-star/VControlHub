import { describe, expect, it } from "vitest";
import { classifyCommandRisk } from "@/lib/command/risk-classifier";
import { commandMentionsSensitivePath } from "@/lib/command/sensitive-paths";

describe("token stores of cloud command lines", () => {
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
