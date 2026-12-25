/**
 * What is wrong with a value a request sent, said as a person would and in the language of the request.
 *
 * A schema without a text of its own answers with the validation library's: "Too small: expected string to have >=1
 * characters", "数值过小：期望 string >=1 字符". What people run into is worded here; for anything rarer the
 * library's messages per locale stay. It takes the words per parse, so nothing global is switched: two requests in
 * different languages can be validated at once. A message a schema's author wrote stays as written.
 */
import type { $ZodRawIssue } from "zod/v4/core";
import zhCN from "zod/v4/locales/zh-CN.js";

import { apiCopy, currentCopyLocale } from "@/lib/i18n/api-copy";

const chinese = zhCN().localeError;

const say = (key: string, value?: string | number) => apiCopy(`apiCopy.validation.value.${key}`, value === undefined ? undefined : { v0: value });
const listed = (values: readonly unknown[]) => values.map(String).join(apiCopy("apiCopy.validation.listSeparator"));

const TYPES: Readonly<Record<string, string>> = { string: "text", number: "number", int: "integer", boolean: "boolean", array: "list" };
const FORMATS = new Set(["email", "url", "date", "datetime"]);

function outOfRange(issue: Extract<$ZodRawIssue, { code: "too_small" | "too_big" }>): string | undefined {
  const small = issue.code === "too_small";
  const bound = small ? issue.minimum : issue.maximum;
  // The bound of a date is a number of milliseconds.
  if (typeof bound !== "number" || issue.origin === "date") return undefined;
  if (issue.origin === "number" || issue.origin === "int") {
    if (small) return say(issue.inclusive ? "min" : "above", bound);
    return say(issue.inclusive ? "max" : "below", bound);
  }
  const unit = issue.origin === "string" ? "Length" : issue.origin === "array" || issue.origin === "set" ? "Items" : null;
  if (!unit) return undefined;
  if (issue.exact) return say(`exact${unit}`, bound);
  if (small && bound === 1) return say("empty");
  return say(`${small ? "min" : "max"}${unit}`, bound);
}

function plainWords(issue: $ZodRawIssue): string | undefined {
  switch (issue.code) {
    case "too_small":
    case "too_big":
      return outOfRange(issue);
    case "invalid_type": {
      if (issue.input === undefined) return say("required");
      const type = TYPES[issue.expected];
      return type ? say(type) : undefined;
    }
    case "invalid_value":
      return say("oneOf", listed(issue.values));
    case "unrecognized_keys":
      return say("unknownFields", listed(issue.keys));
    case "invalid_format":
      return say(FORMATS.has(issue.format) ? issue.format : "format");
    default:
      return undefined;
  }
}

const params = {
  error: (issue: $ZodRawIssue) => plainWords(issue) ?? (currentCopyLocale() === "zh" ? chinese(issue) : undefined),
};

/** Second argument for `schema.safeParse()` / `schema.parse()` when validating what a request sent. */
export function requestParseParams() {
  return params;
}
