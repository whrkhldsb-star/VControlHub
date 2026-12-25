/** Filtering, sorting and paging of the public board, in memory, over its cached DTOs. */
import type { PublicMetricCategory } from "./site-config";
import type { PublicNodeStatus } from "./status";
import type { PublicBoardQuery, PublicNode } from "./types";

const STATUS_ORDER: Record<PublicNodeStatus, number> = { online: 0, maintenance: 1, stale: 2, unknown: 3, offline: 4 };

function sortValue(node: PublicNode, sort: PublicBoardQuery["sort"]): number | null {
  switch (sort) {
    case "cpu":
      return node.metrics.cpu?.usage ?? null;
    case "memory":
      return node.metrics.memory?.usage ?? null;
    case "disk":
      return node.metrics.disk?.usage ?? null;
    case "network": {
      const net = node.metrics.network;
      if (!net || net.rxBytesPerSecond === null || net.txBytesPerSecond === null) return null;
      return net.rxBytesPerSecond + net.txBytesPerSecond;
    }
    case "status":
      return STATUS_ORDER[node.status];
    default:
      return null;
  }
}

/** A sort on a metric the site does not publish falls back to the default order. */
export function effectiveSort(sort: PublicBoardQuery["sort"], allowed: ReadonlySet<PublicMetricCategory>): PublicBoardQuery["sort"] {
  if (sort === "cpu" && !allowed.has("cpu")) return "default";
  if (sort === "memory" && !allowed.has("memory")) return "default";
  if (sort === "disk" && !allowed.has("disk")) return "default";
  if (sort === "network" && !allowed.has("network")) return "default";
  return sort;
}

export function applyBoardQuery(nodes: PublicNode[], query: PublicBoardQuery, allowed: ReadonlySet<PublicMetricCategory>) {
  const needle = query.q.toLocaleLowerCase();
  let filtered = nodes.filter((node) => {
    if (query.status !== "all" && node.status !== query.status) return false;
    if (query.group && node.group !== query.group) return false;
    if (!needle) return true;
    return (
      node.name.toLocaleLowerCase().includes(needle) ||
      (node.region ?? "").toLocaleLowerCase().includes(needle) ||
      (node.group ?? "").toLocaleLowerCase().includes(needle) ||
      node.tags.some((tag) => tag.toLocaleLowerCase().includes(needle))
    );
  });
  const sort = effectiveSort(query.sort, allowed);
  if (sort !== "default") {
    const factor = query.dir === "desc" ? -1 : 1;
    const indexed = filtered.map((node, index) => ({ node, index }));
    indexed.sort((a, b) => {
      if (sort === "name") return factor * a.node.name.localeCompare(b.node.name) || a.index - b.index;
      const av = sortValue(a.node, sort);
      const bv = sortValue(b.node, sort);
      // Nodes without the value go last in either direction.
      if (av === null && bv === null) return a.index - b.index;
      if (av === null) return 1;
      if (bv === null) return -1;
      return factor * (av - bv) || a.index - b.index;
    });
    filtered = indexed.map((entry) => entry.node);
  } else if (query.dir === "desc") {
    filtered = [...filtered].reverse();
  }
  const filteredTotal = filtered.length;
  const totalPages = Math.max(1, Math.ceil(filteredTotal / query.pageSize));
  const page = Math.min(query.page, totalPages);
  const start = (page - 1) * query.pageSize;
  return {
    query: { ...query, sort, page },
    filteredTotal,
    totalPages,
    nodes: filtered.slice(start, start + query.pageSize),
  };
}
