import { AsyncLocalStorage } from "node:async_hooks";
import type { Prisma } from "@prisma/client";
import { stringifyWithBigInt } from "@/lib/format/bigint-json";
import { CONFIG_MAX_FILE_BYTES } from "./config-format";

export function teamScopedWhere(teamId: string) {
  return { teamId };
}

const EXPORT_PAGE_SIZE = 500;

export class ExportTooLargeError extends Error {
  readonly limitBytes: number;
  constructor(limitBytes: number) {
    super(`System export exceeds maximum size of ${limitBytes} bytes`);
    this.name = "ExportTooLargeError";
    this.limitBytes = limitBytes;
  }
}

interface ExportByteBudget {
  readonly maxBytes: number;
  usedBytes: number;
  exceeded: boolean;
}

const exportBudgetStorage = new AsyncLocalStorage<ExportByteBudget>();

/** Run export collectors under a cumulative serialized-byte ceiling to avoid OOM before 413 checks. */
export function withExportByteBudget<T>(maxBytes: number = CONFIG_MAX_FILE_BYTES, fn: () => Promise<T>): Promise<T> {
  return exportBudgetStorage.run({ maxBytes, usedBytes: 0, exceeded: false }, fn);
}

function chargeExportBudget(page: unknown[]): void {
  const budget = exportBudgetStorage.getStore();
  if (!budget) return;
  if (budget.exceeded) throw new ExportTooLargeError(budget.maxBytes);
  if (page.length === 0) return;
  // Compact JSON length is a strict lower bound on pretty-printed export JSON;
  // exceeding it guarantees the final response would exceed maxBytes.
  budget.usedBytes += Buffer.byteLength(stringifyWithBigInt(page), "utf8");
  if (budget.usedBytes > budget.maxBytes) {
    budget.exceeded = true;
    throw new ExportTooLargeError(budget.maxBytes);
  }
}

export type ExportDb = Prisma.TransactionClient;

function paginate<Row, Cursor>(cursorFor: (row: Row) => Cursor) {
  return async function readPages<T extends Row, R = T>(
    fetchPage: (page: { take: number; skip: number; cursor?: Cursor }) => PromiseLike<T[]>,
    projectPage?: (page: T[]) => R[],
  ): Promise<R[]> {
    const rows: R[] = [];
    let cursor: Cursor | undefined;
    for (;;) {
      const budget = exportBudgetStorage.getStore();
      if (budget?.exceeded) throw new ExportTooLargeError(budget.maxBytes);
      const page = await fetchPage({ take: EXPORT_PAGE_SIZE, skip: cursor ? 1 : 0, cursor });
      const projected = projectPage ? projectPage(page) : (page as unknown as R[]);
      chargeExportBudget(projected);
      rows.push(...projected);
      if (page.length < EXPORT_PAGE_SIZE) return rows;
      cursor = cursorFor(page[page.length - 1]!);
    }
  };
}

export const readAllPages = paginate((r: { id: string }) => ({ id: r.id }));
export const readMembershipPages = paginate((r: { userId: string }) => ({ userId: r.userId }));
export const readSettingPages = paginate((r: { key: string }) => ({ key: r.key }));
export const readUserRolePages = paginate((r: { userId: string; roleId: string }) => ({ userId_roleId: { userId: r.userId, roleId: r.roleId } }));
export const readServerGrantPages = paginate((r: { userId: string; serverId: string }) => ({ userId_serverId: { userId: r.userId, serverId: r.serverId } }));
