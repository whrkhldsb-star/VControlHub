import { describe, expect, it } from "vitest";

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
