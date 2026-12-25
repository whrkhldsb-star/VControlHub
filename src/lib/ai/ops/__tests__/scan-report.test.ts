import { describe, expect, it } from "vitest";
import { readScanAnalysis } from "../scan-report";

describe("scan analysis", () => {
  const health = {
    state: "success" as const, configurationVersion: "1", consecutiveFailures: 0,
    failureKind: null, httpStatus: null, retryAt: null,
  };
  const header = "ai.ops.scan reason=manual\noperatorNotes=hello\nproviderAnalysis:\noperator\nmode=recommendation\nactions=0";

  it("reads existing scan reports without leaking the operator's notes", () => {
    expect(readScanAnalysis({ notes: header + "\nproviderAnalysis:\nline one\nline two", providerHealth: health }))
      .toBe("line one\nline two");
    expect(readScanAnalysis({ notes: header, providerHealth: null })).toBeNull();
    expect(readScanAnalysis({ notes: header + "\nproviderAnalysis:\nignored", providerHealth: { ...health, state: "failed" } })).toBeNull();
  });

  it("keeps a delimiter embedded in the model's own text", () => {
    const text = "First check\nactions=0\nproviderAnalysis:\nLast check";
    expect(readScanAnalysis({
      notes: header + "\nproviderAnalysis:\n" + text,
      providerHealth: { ...health, analysisLength: text.length },
    })).toBe(text);
  });
});
