// @vitest-environment node
import { beforeEach, describe, expect, it, vi } from "vitest";
import { z } from "zod";

const mocks = vi.hoisted(() => ({ requireApiSession: vi.fn() }));

vi.mock("@/lib/auth/api-session", () => ({ requireApiSession: mocks.requireApiSession, isSessionPayload: () => true }));
vi.mock("@/lib/auth/require-api-permission", () => ({ requireApiPermission: vi.fn() }));
vi.mock("@/lib/auth/bearer-token", () => ({ hasBearerAuthorization: () => false, authenticateBearerForPermissions: vi.fn() }));

import { ValidationError } from "@/lib/errors";
import { withApiCopyLocale } from "@/lib/i18n/api-copy";

import { withApiRoute } from "@/lib/auth/api-guard";
import { parseSearchParams } from "../parse-search-params";
import { requestParseParams } from "../zod-locale";

const bodySchema = z.object({
  name: z.string().min(1),
  port: z.number().int().max(65_535),
  // A sentence no catalog knows (this test's own) stays as written.
  email: z.string().email("Enter a valid email address"),
});
// Sentences schema authors wrote, as they stand in src/lib/user/schema.ts and src/lib/auth/schema.ts.
const accountSchema = z.object({
  username: z.string().min(2, "Username must be at least 2 characters"),
  displayName: z.string().max(80, "Display name must be at most 80 characters"),
  newPassword: z.string().min(8, "New password must be at least 8 characters"),
  note: z.string().max(500, "Note must be at most 500 characters"),
  port: z.number().int().max(65_535),
});
const account = { username: "alice", displayName: "Alice", newPassword: "Correct-Horse-1", note: "", port: 22 };
const querySchema = z.object({ page: z.coerce.number().int().min(1), size: z.coerce.number().int().max(200) });

async function refusal(locale: "zh" | "en", init: { body?: unknown; search?: string; schema?: z.ZodTypeAny }) {
  const response = await withApiRoute(
    new Request(`https://hub.example/api/demo${init.search ?? ""}`, {
      method: "POST",
      headers: { "content-type": "application/json", cookie: `vps-locale=${locale}` },
      body: JSON.stringify(init.body ?? { name: "n", port: 22, email: "a@b.co" }),
    }),
    { requireAuth: true, bodySchema: init.schema ?? bodySchema, querySchema: init.search ? querySchema : undefined },
    async () => Response.json({ ok: true }),
  );
  const payload = (await response.json()) as { message: string; details?: { issues?: Array<{ path: string; message: string }> } };
  return { status: response.status, message: payload.message, issues: payload.details?.issues ?? [] };
}

beforeEach(() => {
  mocks.requireApiSession.mockResolvedValue({ userId: "u1", username: "alice", roles: ["admin"] });
});

// The validation library says "Too small: expected string to have >=1 characters", or "数值过小：期望 string >=1 字符".
describe("a request refused by its schema", () => {
  it("says so in Chinese on a Chinese page", async () => {
    expect(await refusal("zh", { body: { name: "", port: 22, email: "a@b.co" } })).toEqual({
      status: 400,
      message: "name: 不能为空",
      issues: [{ path: "name", message: "不能为空" }],
    });
  });

  it("keeps English on an English page", async () => {
    expect(await refusal("en", { body: { name: "", port: 22, email: "a@b.co" } })).toEqual({
      status: 400,
      message: "name: must not be empty",
      issues: [{ path: "name", message: "must not be empty" }],
    });
  });

  it("sums up several refused fields in the page's language", async () => {
    const body = { name: "", port: 70_000, email: "nope" };

    const chinese = await refusal("zh", { body });
    expect(chinese.message).toBe("3 个字段未通过校验：name、port、email");
    expect(chinese.issues.map((issue) => issue.message)).toEqual(["不能为空", "不能大于 65535", "Enter a valid email address"]);

    expect((await refusal("en", { body })).message).toBe("3 fields failed validation: name, port, email");
  });

  it("does the same for the query string", async () => {
    expect((await refusal("zh", { search: "?page=0&size=10" })).message).toBe("page: 不能小于 1");
    expect((await refusal("zh", { search: "?page=0&size=500" })).message).toBe("2 个查询参数未通过校验：page、size");
    expect((await refusal("en", { search: "?page=0&size=500" })).message).toBe("2 query parameters failed validation: page, size");
  });

  it("words a query read inside a handler the same way", () => {
    const read = () => {
      try {
        parseSearchParams(new URL("https://hub.example/api/demo?page=0&size=10"), querySchema);
        return null;
      } catch (error) {
        return error instanceof ValidationError ? error.message : String(error);
      }
    };

    expect(withApiCopyLocale("zh", read)).toBe("page: 不能小于 1");
    expect(withApiCopyLocale("en", read)).toBe("page: must be 1 or more");
    // Outside a request (a script, a test): English, as API copy is.
    expect(read()).toBe("page: must be 1 or more");
  });

  it.each<[string, z.ZodType, unknown, string, string]>([
    ["a missing value", z.object({ name: z.string() }), {}, "必填", "is required"],
    ["an empty text", z.string().min(1), "", "不能为空", "must not be empty"],
    ["a short text", z.string().min(8), "ab", "至少 8 个字符", "must have at least 8 characters"],
    ["a long text", z.string().max(80), "x".repeat(81), "最多 80 个字符", "must have at most 80 characters"],
    ["a code of the wrong length", z.string().length(6), "123", "必须正好 6 个字符", "must have exactly 6 characters"],
    ["too many choices", z.array(z.string()).max(1), ["a", "b"], "最多 1 项", "must have at most 1 item"],
    ["no choice", z.array(z.string()).min(1), [], "不能为空", "must not be empty"],
    ["a number that is too large", z.number().max(65_535), 70_000, "不能大于 65535", "must be 65535 or less"],
    ["zero where more is needed", z.number().positive(), 0, "必须大于 0", "must be more than 0"],
    ["a fraction", z.int(), 1.5, "必须是整数", "must be a whole number"],
    ["words for a number", z.coerce.number(), "many", "必须是数字", "must be a number"],
    ["an unknown choice", z.enum(["ask", "auto"]), "never", "只能是其中之一：ask、auto", "must be one of these: ask, auto"],
    ["a field nobody knows", z.strictObject({}), { extra: 1 }, "含有不认识的字段：extra", "has fields nobody knows here: extra"],
    ["a wrong address", z.url(), "nowhere", "必须是网址", "must be a web address"],
    ["a wrong shape", z.string().regex(/^a+$/), "b", "格式不正确", "is not written as expected"],
  ])("names %s the way a person would", (_case, schema, value, zh, en) => {
    const words = (locale: "zh" | "en") => withApiCopyLocale(locale, () => schema.safeParse(value, requestParseParams()).error?.issues[0]?.message);
    expect([words("zh"), words("en")]).toEqual([zh, en]);
  });

  it("leaves what it has no words for to the library, in the reader's language", () => {
    const words = (locale: "zh" | "en") => withApiCopyLocale(locale, () => z.date().max(new Date(0)).safeParse(new Date(1), requestParseParams()).error?.issues[0]?.message);
    expect(words("zh")).toMatch(/[\u4e00-\u9fff]/);
    expect(words("en")).toMatch(/^Too big/);
  });
});

// The reset-password dialog of a Chinese page said "newPassword: New password must be at least 8 characters":
// the sentence a schema's author wrote is a literal, which no locale of the validation library touches, and
// the field's internal name was put in front of it.
describe("a request refused with a sentence its schema's author wrote", () => {
  it("is answered with that sentence in the page's language, without the field's internal name", async () => {
    const body = { ...account, newPassword: "ab" };
    expect(await refusal("zh", { schema: accountSchema, body })).toEqual({
      status: 400,
      message: "新密码至少 8 位",
      issues: [{ path: "newPassword", message: "新密码至少 8 位" }],
    });
    expect(await refusal("en", { schema: accountSchema, body })).toEqual({
      status: 400,
      message: "New password must be at least 8 characters",
      issues: [{ path: "newPassword", message: "New password must be at least 8 characters" }],
    });
  });

  it("says what is wrong with each field when several are, instead of listing their internal names", async () => {
    const body = { ...account, username: "a", newPassword: "ab" };
    expect((await refusal("zh", { schema: accountSchema, body })).message).toBe("用户名至少 2 个字符；新密码至少 8 位");
    expect((await refusal("en", { schema: accountSchema, body })).message).toBe("Username must be at least 2 characters; New password must be at least 8 characters");
  });

  it("stops after three sentences", async () => {
    const body = { ...account, username: "a", displayName: "x".repeat(81), newPassword: "ab", note: "x".repeat(501) };
    expect((await refusal("zh", { schema: accountSchema, body })).message).toBe("用户名至少 2 个字符；显示名称最多 80 个字符；新密码至少 8 位…");
    expect((await refusal("en", { schema: accountSchema, body })).message).toBe(
      "Username must be at least 2 characters; Display name must be at most 80 characters; New password must be at least 8 characters…",
    );
  });

  it("keeps the field names when one of the refusals is the validation library's own, which names nothing", async () => {
    const body = { ...account, newPassword: "ab", port: 70_000 };
    const chinese = await refusal("zh", { schema: accountSchema, body });
    expect(chinese.message).toBe("2 个字段未通过校验：newPassword、port");
    expect(chinese.issues).toEqual([
      { path: "newPassword", message: "新密码至少 8 位" },
      { path: "port", message: "不能大于 65535" },
    ]);
  });
});
