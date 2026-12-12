import { describe, expect, expectTypeOf, it } from "vitest";

import { err, ok, toResponse, type ActionResult } from "@/lib/action-result";
import {
  FileSystemError,
  isAbortError,
  isAuthorizationError,
  isPgPoolTimeout,
  isPrismaError,
  isPrismaInitializationError,
  postgresErrorCode,
  prismaErrorCode,
} from "@/lib/errors/adapters";
import { AuthError, ForbiddenError, isAppError } from "@/lib/errors";
import { apiError } from "@/lib/http/api-error";
import { ApiErrorCodeValues, type ApiErrorCode } from "@/lib/http/api-error-codes";

describe("in-process action results", () => {
  it("narrows the result and keeps the original data or failure details", () => {
    const data = { id: "a" };
    const details = { fieldErrors: { id: ["required"] } };
    const save = (valid: boolean): ActionResult<typeof data> =>
      valid ? ok(data) : err("VALIDATION_FAILED", "Invalid", details);

    const saved = save(true);
    const refused = save(false);
    expect(saved).toStrictEqual({ ok: true, data });
    expect(refused).toStrictEqual({ ok: false, code: "VALIDATION_FAILED", message: "Invalid", details });
    if (!saved.ok || refused.ok) throw new Error("Unexpected result");
    expectTypeOf(saved.data).toEqualTypeOf<typeof data>();
    expectTypeOf(refused.code).toEqualTypeOf<ApiErrorCode>();
    expect(saved.data).toBe(data);
    expect(refused.details).toBe(details);
    expect(err("CONFLICT", "Taken")).toStrictEqual({ ok: false, code: "CONFLICT", message: "Taken" });
  });

  it("sends the original success body and accepts a route's creation status", async () => {
    const data = { item: { id: "a" }, ok: false };
    const response = toResponse(ok(data), { successStatus: 201 });
    expect(response.status).toBe(201);
    expect(await response.json()).toStrictEqual(data);
  });

  it("serializes integer data and error details only at the HTTP boundary", async () => {
    const data = { sizes: [BigInt(42), BigInt("9007199254740993")] };
    const expected = { sizes: [42, "9007199254740993"] };
    expect(await toResponse(ok(data)).json()).toEqual(expected);
    expect(await toResponse(err("CONFLICT", "Taken", data)).json()).toEqual({
      code: "CONFLICT", message: "Taken", error: "Taken", details: expected,
    });
    expect(data.sizes[0]).toBe(BigInt(42));
  });

  it.each([false, 0, "", null])("preserves the JSON value %j", async (data) => {
    const response = toResponse(ok(data));
    expect(response.status).toBe(200);
    expect(await response.json()).toBe(data);
  });

  it("answers void mutations without a JSON body", async () => {
    const response = toResponse(ok(undefined));
    expect(response.status).toBe(204);
    expect(await response.text()).toBe("");
    expect(toResponse(ok(undefined), { successStatus: 202 }).status).toBe(202);
  });

  it.each([
    ["VALIDATION_FAILED", 400], ["TWO_FACTOR_DISABLED", 400], ["AUTH_REQUIRED", 401],
    ["FORBIDDEN", 403], ["NOT_FOUND", 404], ["METHOD_NOT_ALLOWED", 405],
    ["CONFLICT", 409], ["UPLOAD_OUTCOME_UNKNOWN", 409], ["UPLOAD_FINALIZATION_BUSY", 409],
    ["REQUEST_ENTITY_TOO_LARGE", 413], ["UNSUPPORTED_MEDIA_TYPE", 415], ["BUSINESS_RULE_FAILED", 422],
    ["RATE_LIMITED", 429], ["INTERNAL_ERROR", 500], ["EXTERNAL_SERVICE_ERROR", 502],
    ["DATABASE_ERROR", 503], ["TIMEOUT", 504],
  ] as const)("emits the existing %s envelope with HTTP %i", async (code, status) => {
    const response = toResponse(err(code, "Refused"), { successStatus: 201 });
    expect(response.status).toBe(status);
    expect(await response.json()).toStrictEqual({ code, message: "Refused", error: "Refused" });
  });

  it("has an error status and preserves the legacy mirror for every legal code", async () => {
    for (const code of ApiErrorCodeValues) {
      const response = toResponse(err(code, "拒绝"));
      expect(response.status).toBeGreaterThanOrEqual(400);
      expect(response.status).toBeLessThan(600);
      expect(await response.json()).toStrictEqual({ code, message: "拒绝", error: "拒绝" });
    }
  });

  it.each([undefined, null, false, 0, { code: "detail", error: "nested" }])(
    "matches apiError byte for byte with route-specific status and details %j",
    async (details) => {
      const response = toResponse(err("GENERIC_ERROR", "Closed", details), { errorStatus: 499 });
      const expected = apiError({ code: "GENERIC_ERROR", message: "Closed", details, status: 499 });
      expect(response.status).toBe(expected.status);
      expect(response.headers.get("content-type")).toBe(expected.headers.get("content-type"));
      expect(await response.text()).toBe(await expected.text());
    },
  );
});

describe("error boundaries", () => {
  it("recognizes DOM, cross-realm and Node aborts without swallowing timeouts", () => {
    expect(isAbortError(new DOMException("Cancelled", "AbortError"))).toBe(true);
    expect(isAbortError(AbortSignal.abort().reason)).toBe(true);
    expect(isAbortError({ name: "AbortError", message: "" })).toBe(true);
    expect(isAbortError({ code: "ABORT_ERR" })).toBe(true);
    expect(isAbortError(new DOMException("Expired", "TimeoutError"))).toBe(false);
    expect(isAbortError(new Error("AbortError"))).toBe(false);
    expect(isAbortError({ code: 20 })).toBe(false);
  });

  it("recognizes authorization refusals across bundles and the Next digest boundary", () => {
    expect(isAuthorizationError(new ForbiddenError())).toBe(true);
    expect(isAuthorizationError({ code: "FORBIDDEN" })).toBe(true);
    expect(isAuthorizationError({ code: "PERMISSION_DENIED" })).toBe(true);
    expect(isAuthorizationError({ digest: "FORBIDDEN" })).toBe(true);
    expect(isAuthorizationError({ name: "ForbiddenError" })).toBe(true);
    expect(isAuthorizationError(new AuthError())).toBe(false);
    expect(isAuthorizationError({ status: 403, message: "ForbiddenError" })).toBe(false);
  });

  it("reads Prisma codes without requiring a particular Prisma runtime", () => {
    expect(isPrismaError({ code: "P2002" })).toBe(true);
    expect(isPrismaError({ name: "PrismaClientValidationError" })).toBe(true);
    expect(isPrismaError({ clientVersion: "7.9.0" })).toBe(true);
    expect(isPrismaError({ name: 42, code: "ECONNRESET" })).toBe(false);
    expect(prismaErrorCode({ code: "P2002" })).toBe("P2002");
    expect(prismaErrorCode({ code: "P2025" })).toBe("P2025");
    expect(prismaErrorCode({ errorCode: "P1001" })).toBe("P1001");
    expect(isPrismaInitializationError({ name: "PrismaClientInitializationError" })).toBe(true);
    expect(isPrismaInitializationError({ name: "PrismaClientKnownRequestError" })).toBe(false);
    expect(prismaErrorCode({ code: "P0001" })).toBeUndefined();
    expect(prismaErrorCode({ code: "P2002x" })).toBeUndefined();
    expect(prismaErrorCode(new Error("P2025"))).toBeUndefined();
  });

  it("separates direct and adapter-wrapped SQLSTATEs from Prisma and socket codes", () => {
    expect(postgresErrorCode({ code: "55P03" })).toBe("55P03");
    expect(postgresErrorCode({ code: "23505" })).toBe("23505");
    expect(postgresErrorCode({ code: "P0001" })).toBe("P0001");
    expect(postgresErrorCode({ code: "P2010", meta: { code: "40001" } })).toBe("40001");
    expect(postgresErrorCode({
      code: "P2010", meta: { driverAdapterError: { cause: { originalCode: "40P01" } } },
    })).toBe("40P01");
    expect(postgresErrorCode({ code: "P2002" })).toBeUndefined();
    expect(postgresErrorCode({ code: "EPIPE" })).toBeUndefined();
    expect(postgresErrorCode({ code: 23505 })).toBeUndefined();
  });

  it("distinguishes pg-pool queue exhaustion from a connection failure", () => {
    expect(isPgPoolTimeout(new Error("timeout exceeded when trying to connect"))).toBe(true);
    expect(isPgPoolTimeout(new Error("Connection terminated due to connection timeout"))).toBe(false);
    expect(isPgPoolTimeout({ message: "timeout exceeded when trying to connect" })).toBe(false);
    expect(isPgPoolTimeout(new FileSystemError("ENOENT", "timeout exceeded when trying to connect"))).toBe(false);
  });

  it("retains errno semantics without exposing filesystem messages through apiCatch", () => {
    const error = new FileSystemError("ENOTEMPTY", "Directory not empty");
    expect(error).toBeInstanceOf(Error);
    expect(error).toMatchObject({ code: "ENOTEMPTY", message: "Directory not empty" });
    expect(isAppError(error)).toBe(false);
  });

  it.each([null, undefined, 42, "P2002", [], {}])("ignores non-errors (%j)", (value) => {
    expect(isAbortError(value)).toBe(false);
    expect(isAuthorizationError(value)).toBe(false);
    expect(isPrismaError(value)).toBe(false);
    expect(isPrismaInitializationError(value)).toBe(false);
    expect(prismaErrorCode(value)).toBeUndefined();
    expect(postgresErrorCode(value)).toBeUndefined();
    expect(isPgPoolTimeout(value)).toBe(false);
  });
});
