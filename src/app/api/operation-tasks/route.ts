import { apiCopy } from "@/lib/i18n/api-copy";
import { z } from "zod";
import { withApiRoute } from "@/lib/auth/api-guard";
import { csvCell } from "@/lib/http/csv";
import { parseSearchParams } from "@/lib/http/parse-search-params";
import { listOperationTaskResult } from "@/lib/operation-task/service";
import { parseCommandOriginFilter } from "@/lib/command/filed-through";
import type { OperationTask, OperationTaskStatus } from "@/lib/operation-task/dto";
import { jsonResponse } from "@/lib/http/json-response";

const STATUS_VALUES = ["pending", "running", "completed", "failed", "rejected", "cancelled", "paused"] as const;
const SORT_VALUES = ["recent", "attention"] as const;

/**
 * The route used to inline `new URL(req.url).searchParams` and
 * call `.get()` + manual `.split()` + ad-hoc `Number()` casts. The only
 * validation was a `Set.has()` for the sort enum, and empty strings
 * (`?limit=`) silently coerced to `0`. Replace the ad-hoc block with a
 * `parseSearchParams(...)` zod call so unknown keys surface a unified 400
 * and the route can lean on type-narrowed values.
 *
 * Validation notes:
 *   - `?limit=` still resolves to `undefined` (service falls back to
 *     `configuredLimit`). NaN values are rejected with 400.
 *   - Every comma-separated status token must be known; typos return 400.
 *   - Unknown sort values return 400 instead of silently changing semantics.
 *   - `?format=xml` (or any value other than `csv` / `json`) is now 400
 *     instead of silently falling through to JSON. The two values that
 *     matter are still accepted.
 */
const operationTasksQuerySchema = z.object({
  limit: z.preprocess(
    (v) => (v === "" || v == null) ? undefined : Number(v),
    // `.int()` matters: the value ends up as Prisma `take`, which rejects a
    // fractional row count — `?limit=5.7` would surface as a 500 instead of
    // the 400 every other bad limit gets.
    z.number().int().nonnegative().max(9999).optional(),
  ),
  status: z.string().max(256).superRefine((value, ctx) => {
    const tokens = value.split(",").map((item) => item.trim()).filter(Boolean);
    if (tokens.length === 0 || tokens.some((item) => !(STATUS_VALUES as readonly string[]).includes(item))) {
      ctx.addIssue({ code: "custom", message: "Unknown operation task status" });
    }
  }).optional(),
  taskType: z.string().trim().min(1).max(64).optional(),
  sort: z.enum(SORT_VALUES).optional(),
  q: z.string().trim().max(200).optional(),
  awaitingApproval: z.enum(["1", "true", "0", "false"]).optional(),
  /** Where the tasks came from (a command origin, either case): `?source=api` is what came through API tokens. */
  source: z.string().trim().max(32).refine((value) => parseCommandOriginFilter(value) !== null, "Unknown task source").optional(),
  format: z.enum(["csv", "json"]).optional(),
});

function parseStatusFilter(value: string | null | undefined): OperationTaskStatus | OperationTaskStatus[] | undefined {
  if (!value) return undefined;
  const list = value
    .split(",")
    .map((item) => item.trim())
    .filter((item): item is OperationTaskStatus => (STATUS_VALUES as readonly string[]).includes(item));
  if (list.length === 0) return undefined;
  return list.length === 1 ? list[0] : list;
}

function taskToCsvRow(task: OperationTask) {
  return [
    task.id,
    task.source,
    task.sourceId,
    task.taskType,
    task.status,
    task.title,
    task.actor,
    task.createdAt,
    task.updatedAt,
    task.progress,
    task.logPreview?.join("\n"),
    task.foldedCount,
    task.href,
  ].map(csvCell).join(",");
}

function operationTasksCsv(tasks: OperationTask[]) {
  const header = ["id", "source", "sourceId", "taskType", "status", "title", "actor", "createdAt", "updatedAt", "progress", "logPreview", "foldedCount", "href"].join(",");
  return [header, ...tasks.map(taskToCsvRow)].join("\n");
}

export const dynamic = "force-dynamic";

export async function GET(request: Request) {
  return withApiRoute(
    request,
    {
      permission: "task:read",
      optionalTokenPermissions: ["storage:read", "server:ssh", "storage:manage-node", "command:read", "command:approve", "server:read", "deploy:read", "backup:read", "team:manage"],
      errorMessage: apiCopy("apiCopy.failed.to.fetch.task.list.b6825ee7"),
    },
    async ({ session }) => {
      const q = parseSearchParams(request, operationTasksQuerySchema);
      const awaitingApproval = q.awaitingApproval === "1" || q.awaitingApproval === "true";
      const result = await listOperationTaskResult({
        limit: q.limit,
        status: parseStatusFilter(q.status),
        // `taskType` is already trimmed and non-empty, and `sort` already
        // narrowed to the enum, by `operationTasksQuerySchema` above.
        taskType: q.taskType,
        sort: q.sort,
        ...(q.q ? { q: q.q } : {}),
        ...(awaitingApproval ? { awaitingApproval: true } : {}),
        ...(q.source ? { origin: parseCommandOriginFilter(q.source)! } : {}),
      }, session);
      if (q.format === "csv") {
        return new Response(operationTasksCsv(result.tasks), {
          headers: {
            "content-type": "text/csv; charset=utf-8",
            "content-disposition": 'attachment; filename="operation-tasks.csv"',
            "cache-control": "no-store",
          },
        });
      }
      return jsonResponse(result);
    },
  );
}
