// @vitest-environment node
import { expect, it } from "vitest";

import { OFFSITE_SETTINGS_SECTIONS } from "../field-schema-offsite";

// The form says what is wrong under the field before the save asks to confirm a high-risk change, by the save's rule.
it("[P3-11] checks the same fields in the settings form, before the save asks to confirm", () => {
  const fields = OFFSITE_SETTINGS_SECTIONS[0]!.fields;
  const check = (key: string, value: string, settings: Record<string, string> = {}) => fields.find((field) => field.key === key)!.validate!(value, settings);
  expect(check("offsite.endpoint", "http://127.0.0.1:9")).toEqual({ key: "settingsClient.validate.offsite.endpoint.blockedHost" });
  expect(check("offsite.endpoint", "")).toBeNull();
  expect(check("offsite.bucket", "Bad Bucket")).toEqual({ key: "settingsClient.validate.offsite.bucket.invalid" });
  expect(check("offsite.pathPrefix", "", { "offsite.enabled": "true" })).toEqual({ key: "settingsClient.validate.offsite.pathPrefix.required" });
  expect(check("offsite.pathPrefix", "backups", { "offsite.enabled": "true" })).toBeNull();
});
