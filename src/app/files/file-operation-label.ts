type Translate = (key: string, vars?: Record<string, string | number>) => string;

export type LabelledFileOperation = {
  title: string;
  /** Null on a row whose payload cannot be read: its stored title is all there is. */
  action: "copy" | "move" | "delete" | null;
  count: number | null;
  name?: string | null;
  targetNodeName?: string | null;
};

/** What a file task does, in words: "复制“report.pdf”等 3 项到 NAS". */
export function fileOperationLabel(t: Translate, job: LabelledFileOperation): string {
  if (!job.action) return job.title;
  const action = t(`fileOperations.${job.action}`);
  const count = job.count ?? 1;
  const what = !job.name ? t("fileOperations.what.unnamed", { action, count })
    : count > 1 ? t("fileOperations.what.several", { action, name: job.name, count })
      : t("fileOperations.what.one", { action, name: job.name });
  return job.targetNodeName ? t("fileOperations.what.toNode", { what, node: job.targetNodeName }) : what;
}

/** How far a running task is: files within the item it works on, else items; empty when there is nothing to count. */
export function fileOperationProgress(t: Translate, progress: string | null): string {
  const counted = /^(\d+)\/(\d+)(?: \((\d+)\/(\d+)\))?$/.exec(progress ?? "");
  if (!counted) return "";
  const [, items, ofItems, files, ofFiles] = counted;
  if (files !== undefined) return t("fileOperations.progress.files", { done: files, total: ofFiles! });
  return Number(ofItems) > 1 ? t("fileOperations.progress.items", { done: items!, total: ofItems! }) : "";
}
