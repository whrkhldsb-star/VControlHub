import { isForbiddenErrorLike } from "@/lib/errors";
import { isRecord } from "@/lib/type-guards";

/** Node-compatible failures for operations performed through a CLI or a remote filesystem. */
export class FileSystemError extends Error {
  constructor(readonly code: "ENOENT" | "EEXIST" | "ENOTEMPTY", message: string) {
    super(message);
  }
}

// A fetch can reject with a DOMException from a different realm or a Node AbortError.
const ABORT_ERROR_NAME = "AbortError";

export function isAbortError(error: unknown): boolean {
  if (!isRecord(error)) return false;
  return error.code === "ABORT_ERR" || (error.name === ABORT_ERROR_NAME && typeof error.message === "string");
}

/** Recognize a permission refusal across bundles and after Next redacts server errors. */
export function isAuthorizationError(error: unknown): boolean {
  if (!isRecord(error)) return false;
  return error.code === "FORBIDDEN" || error.code === "PERMISSION_DENIED" || isForbiddenErrorLike({
    name: typeof error.name === "string" ? error.name : undefined,
    digest: typeof error.digest === "string" ? error.digest : undefined,
  });
}

/** Prisma uses errorCode during initialization and code for known request errors. */
export function prismaErrorCode(error: unknown): string | undefined {
  if (!isRecord(error)) return undefined;
  const code = error.code ?? error.errorCode;
  return typeof code === "string" && /^P[1-9]\d{3}$/.test(code) ? code : undefined;
}

// Initialization can fail before Prisma assigns an errorCode. Keep the runtime out of client bundles.
const PRISMA_INITIALIZATION_ERROR = "PrismaClientInitializationError";

export function isPrismaInitializationError(error: unknown): boolean {
  return isRecord(error) && error.name === PRISMA_INITIALIZATION_ERROR;
}

const PRISMA_VALIDATION_ERROR = "PrismaClientValidationError";

/** The query never reached the database: Prisma found its data wrong. */
export function isPrismaValidationError(error: unknown): boolean {
  return isRecord(error) && error.name === PRISMA_VALIDATION_ERROR;
}

/** Validation and initialization failures can contain SQL or model names even without a request code. */
export function isPrismaError(error: unknown): boolean {
  if (!isRecord(error)) return false;
  return "clientVersion" in error || prismaErrorCode(error) !== undefined
    || (typeof error.name === "string" && error.name.startsWith("PrismaClient"));
}

/** SQLSTATE from pg, or from the driver metadata Prisma attaches to a failed raw query. */
export function postgresErrorCode(error: unknown): string | undefined {
  if (!isRecord(error)) return undefined;
  const meta = isRecord(error.meta) ? error.meta : undefined;
  const driver = meta?.driverAdapterError;
  const cause = isRecord(driver) ? driver.cause : undefined;
  const originalCode = isRecord(cause) ? cause.originalCode : undefined;
  const code = originalCode ?? meta?.code ?? error.code;
  return typeof code === "string" && /^(?:\d[A-Z0-9]|F0|HV|P0|XX)[A-Z0-9]{3}$/.test(code) ? code : undefined;
}

// pg-pool gives queued checkouts a plain Error with no SQLSTATE or Node error code.
const PG_POOL_CHECKOUT_TIMEOUT = "timeout exceeded when trying to connect";

export function isPgPoolTimeout(error: unknown): boolean {
  return error instanceof Error && !("code" in error) && error.message === PG_POOL_CHECKOUT_TIMEOUT;
}

// Pool exhaustion, an interrupted transaction, serialization failure or deadlock.
// A raw query can wrap the PostgreSQL code in Prisma's generic P2010.
const RETRYABLE_PRISMA_REQUESTS = new Set(["P2024", "P2028", "P2034", "P2037"]);
const RETRYABLE_POSTGRES_REQUESTS = new Set(["40001", "40P01", "53300"]);

/** Only replay an operation that already has an idempotency or transaction boundary. */
export function isRetryableDatabaseRequest(error: unknown): boolean {
  return isPgPoolTimeout(error)
    || RETRYABLE_PRISMA_REQUESTS.has(prismaErrorCode(error) ?? "")
    || RETRYABLE_POSTGRES_REQUESTS.has(postgresErrorCode(error) ?? "");
}
