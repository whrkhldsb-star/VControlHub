import { AppError } from "@/lib/errors";

/**
 * The part of an import failure an administrator may read. A typed application
 * error was written for people (a missing customer, a refused setting, no
 * administrator left): its sentence says what to fix in the file. Anything
 * else — a Prisma or SQL error — can quote rows, columns and constraint names,
 * and stays in the server log.
 */
export function safeImportFailureReason(error: unknown): string | undefined {
  if (!(error instanceof AppError)) return undefined;
  const reason = error.message.trim();
  return reason ? reason.slice(0, 500) : undefined;
}
