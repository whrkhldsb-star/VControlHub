import { api } from "@/lib/http/api-client";
import type { getServerOperationTargets } from "@/lib/server/inventory";

export type ServerOperationTargets = Awaited<ReturnType<typeof getServerOperationTargets>>;

export function loadServerOperationTargets(
  kind: "command" | "batch" | "deployment",
  input: { query?: string; page?: number } = {},
) {
  return api.get<ServerOperationTargets>("/api/servers/operation-targets", {
    params: { kind, query: input.query ?? "", page: String(input.page ?? 1) },
    cache: "no-store",
  });
}
