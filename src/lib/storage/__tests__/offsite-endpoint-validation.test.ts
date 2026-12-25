import { describe, expect, it } from "vitest";
import { S3Client } from "@/lib/storage/offsite/s3-client";
import { validateOffsiteConfigForUse } from "@/lib/storage/offsite/schema";

describe("Round 14 full-system audit regressions", () => {
  it("rejects unsafe S3 bucket names and blocks loopback/IMDS offsite endpoints", () => {
    expect(
      validateOffsiteConfigForUse({
        enabled: true,
        provider: "s3",
        endpoint: "https://s3.example.com",
        region: "us-east-1",
        bucket: "../admin-bucket",
        accessKeyId: "AKIAEXAMPLE",
        secretAccessKey: "secret",
        pathPrefix: "vcontrolhub/",
        dailyWindowHour: 3,
        retentionDays: 30,
        failureAlertRecipient: "",
      }).length,
    ).toBeGreaterThan(0);

    expect(
      validateOffsiteConfigForUse({
        enabled: true,
        provider: "minio",
        endpoint: "https://127.0.0.1:9000",
        region: "us-east-1",
        bucket: "valid-bucket-01",
        accessKeyId: "AKIAEXAMPLE",
        secretAccessKey: "secret",
        pathPrefix: "vcontrolhub/",
        dailyWindowHour: 3,
        retentionDays: 30,
        failureAlertRecipient: "",
      }).length,
    ).toBeGreaterThan(0);

    expect(
      () =>
        new S3Client({
          endpoint: "https://169.254.169.254",
          region: "us-east-1",
          bucket: "valid-bucket-01",
          accessKeyId: "AKIAIOSFODNN7EXAMPLE",
          secretAccessKey: "wJalrXUtnFEMI/K7MDENG/bPxRfiCYEXAMPLEKEY",
        }),
    ).toThrow();
  });
});
