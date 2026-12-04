export function deletionGeneration(entry: { id: string; deleteBatchId?: string | null; deletedAt?: string | Date | null }) {
  const date = entry.deletedAt instanceof Date ? entry.deletedAt.toISOString() : entry.deletedAt;
  return `${entry.id}:${entry.deleteBatchId ?? date ?? ""}`;
}
