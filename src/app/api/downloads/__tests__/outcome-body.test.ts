import { describe, expect, it } from "vitest";
import { DownloadOutcomeError } from "@/lib/downloads/outcome-error";
import { NotFoundError } from "@/lib/errors";
import { downloadFailure } from "../result";

describe("download failure bodies", () => {
  it.each([["INVALID_INPUT", 400], ["FORBIDDEN", 403], ["CONFLICT", 409], ["INTERNAL_ERROR", 500], ["EXTERNAL_SERVICE_ERROR", 502]] as const)(
    "answers an expected %s failure with only its message and HTTP %i",
    async (code, status) => {
      const response = downloadFailure(new DownloadOutcomeError(code, "Refused"));
      expect(response.status).toBe(status);
      expect(await response.json()).toStrictEqual({ error: "Refused" });
    },
  );

  it("reports the state that won a conflict and the URLs a partial batch left, not a message", async () => {
    const conflict = downloadFailure(new DownloadOutcomeError("CONFLICT", "Gone", { status: "COMPLETED", progress: "100%" }));
    expect(conflict.status).toBe(409);
    expect(await conflict.json()).toStrictEqual({ status: "COMPLETED", progress: "100%" });
    const batch = { error: "Failed", code: "DOWNLOAD_DISPATCH_FAILED", taskIds: [], succeededTaskIds: ["t1"], remainingUrls: ["https://b.example/x"] };
    const partial = downloadFailure(new DownloadOutcomeError("INTERNAL_ERROR", "Failed", batch));
    expect(partial.status).toBe(500);
    expect(await partial.json()).toStrictEqual(batch);
  });

  it("leaves every other error to the route guard and its envelope", () => {
    const missing = new NotFoundError("Task not found");
    expect(() => downloadFailure(missing)).toThrow(missing);
  });
});
