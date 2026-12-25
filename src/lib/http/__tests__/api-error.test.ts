import { describe, expect, it, vi } from "vitest";
import { apiCatch, apiError } from "@/lib/http/api-error";
import {
  AuthError,
  BusinessError,
  NotFoundError,
  ValidationError,
} from "@/lib/errors";
import { withApiCopyLocale } from "@/lib/i18n/api-copy";

async function readJson(res: Response) {
  return (await res.json()) as Record<string, unknown>;
}

describe("lib/http/api-error", () => {
  describe("apiError", () => {
    it("structured form emits code + message + error mirror", async () => {
      const res = apiError({
        code: "INVALID_PORT",
        message: "端口非法",
        status: 400,
      });
      expect(res.status).toBe(400);
      const body = await readJson(res);
      expect(body.code).toBe("INVALID_PORT");
      expect(body.message).toBe("端口非法");
      expect(body.error).toBe("端口非法");
      expect(body.details).toBeUndefined();
    });

    it("structured form preserves details payload", async () => {
      const res = apiError({
        code: "VALIDATION_FAILED",
        message: "x",
        status: 400,
        details: { fieldErrors: { name: ["required"] } },
      });
      const body = await readJson(res);
      expect(body.details).toEqual({ fieldErrors: { name: ["required"] } });
    });

    it("legacy (status, message) form defaults code=GENERIC_ERROR", async () => {
      const res = apiError(403, "无权访问");
      expect(res.status).toBe(403);
      const body = await readJson(res);
      expect(body.code).toBe("GENERIC_ERROR");
      expect(body.message).toBe("无权访问");
      expect(body.error).toBe("无权访问");
    });

    it("legacy form accepts optional code arg", async () => {
      const res = apiError(403, "无权访问", "PERMISSION_DENIED");
      const body = await readJson(res);
      expect(body.code).toBe("PERMISSION_DENIED");
    });
  });

  describe("apiCatch", () => {
    it("logs an internal 5xx exactly once", async () => {
      const errors = vi.spyOn(console, "error").mockImplementation(() => undefined);
      try {
        const res = apiCatch(new Error("db exploded"), 500, "Operation failed");
        expect(res.status).toBe(500);
        expect(errors).toHaveBeenCalledTimes(1);
      } finally {
        errors.mockRestore();
      }
    });

    it("logs what another machine did not answer as a warning, not as this application's error", async () => {
      const errors = vi.spyOn(console, "error").mockImplementation(() => undefined);
      const warnings = vi.spyOn(console, "warn").mockImplementation(() => undefined);
      try {
        const res = apiCatch(new BusinessError("无法连接服务器：SSH handshake timed out", { reason: "unreachable" }, 502));
        expect(res.status).toBe(502);
        expect(errors).not.toHaveBeenCalled();
        expect(warnings).toHaveBeenCalledTimes(1);
        apiCatch(new Error("socket hang up"), 502, "Operation failed");
        expect(errors).toHaveBeenCalledTimes(1);
      } finally {
        errors.mockRestore();
        warnings.mockRestore();
      }
    });

    it("AppError subclass → maps status + code + details", async () => {
      const res = apiCatch(
        new ValidationError("bad", { fieldErrors: { x: ["required"] } }),
      );
      expect(res.status).toBe(400);
      const body = await readJson(res);
      expect(body.code).toBe("VALIDATION_FAILED");
      expect(body.message).toBe("bad");
      expect(body.details).toEqual({ fieldErrors: { x: ["required"] } });
    });

    it("NotFoundError → 404", async () => {
      const res = apiCatch(new NotFoundError("missing"));
      expect(res.status).toBe(404);
      const body = await readJson(res);
      expect(body.code).toBe("NOT_FOUND");
    });

    it("AuthError → 401", async () => {
      const res = apiCatch(new AuthError());
      expect(res.status).toBe(401);
      const body = await readJson(res);
      expect(body.code).toBe("AUTH_REQUIRED");
    });

    it("BusinessError default 422", async () => {
      const res = apiCatch(new BusinessError("storage offline"));
      expect(res.status).toBe(422);
      const body = await readJson(res);
      expect(body.code).toBe("BUSINESS_RULE_FAILED");
    });

    it("plain Error → fallbackStatus / GENERIC_ERROR for 4xx, message masked", async () => {
      // Plain Errors are internal faults: their messages can carry paths,
      // SQL fragments and stack context, so they never reach the client
      // regardless of the route's fallback status. Routes that want to
      // surface copy for an expected failure throw a typed AppError.
      const res = apiCatch(new Error("oops"), 400);
      expect(res.status).toBe(400);
      const body = await readJson(res);
      expect(body.code).toBe("GENERIC_ERROR");
      expect(body.message).toBe("Operation failed");
      expect(body.error).toBe("Operation failed");
    });

    it("redacts an internal exception on a route with a client-error fallback", () => {
      const warn = vi.spyOn(console, "warn").mockImplementation(() => undefined);
      try {
        apiCatch(new Error("upstream token=synthetic-test-value"), 400);
        expect(warn).toHaveBeenCalledOnce();
        expect(String(warn.mock.calls[0]?.[0])).toContain("[REDACTED]");
        expect(String(warn.mock.calls[0]?.[0])).not.toContain("synthetic-test-value");
      } finally {
        warn.mockRestore();
      }
    });

    it("plain Error → INTERNAL_ERROR for 5xx fallback and does not leak message", async () => {
      const res = apiCatch(new Error("oops secret db detail"), 500);
      expect(res.status).toBe(500);
      const body = await readJson(res);
      expect(body.code).toBe("INTERNAL_ERROR");
      expect(body.message).toBe("Operation failed");
      expect(body.error).toBe("Operation failed");
    });

    it("says that the server's disk refused, without the path on the host", async () => {
      const refused = Object.assign(new Error("EACCES: permission denied, open '/var/lib/console/storage/a.zip'"), { code: "EACCES", syscall: "open", path: "/var/lib/console/storage/a.zip" });
      const res = withApiCopyLocale("en", () => apiCatch(refused, 500, "Download failed"));
      expect(res.status).toBe(500);
      const { message } = await res.json();
      expect(message).toMatch(/^Download failed: The system account this site runs as may not use it/);
      expect(message).not.toContain("/var/lib");
    });

    it("non-Error value → fallback message + INTERNAL_ERROR", async () => {
      const res = apiCatch("string thrown", 500);
      expect(res.status).toBe(500);
      const body = await readJson(res);
      expect(body.code).toBe("INTERNAL_ERROR");
      expect(body.message).toBe("Operation failed");
    });
  });
});
