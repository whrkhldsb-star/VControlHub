import { z } from "zod";

export const FILE_OPERATION_JOB_TYPE = "storage.file-operation";
/** Nothing was changed: another operation holds the same paths. The item can be tried again. */
export class FileOperationBusyError extends Error {}
export const fileOperationSchema = z.object({
  requestId: z.string().uuid(),
  action: z.enum(["copy", "move", "delete"]),
  fileEntryIds: z
    .array(z.string().min(1).max(128))
    .min(1)
    .max(1000)
    .transform((ids) => [...new Set(ids)]),
  targetDir: z.string().max(512).default("."),
  /** The node a copy or move goes to. Without it, or naming the entry's own node, it stays on that node. */
  targetNodeId: z.string().min(1).max(128).optional(),
  policy: z.enum(["skip", "rename", "overwrite"]).default("rename"),
});
export type FileOperationInput = z.infer<typeof fileOperationSchema>;
export type FileOperationResult = {
  id: string;
  name?: string;
  state: "running" | "success" | "skipped" | "error";
  error?: string;
  path?: string;
  /** When a copy to another node started this entry: a worker that takes the job over continues into `path`. */
  since?: string;
  /** A cross-node move can continue only with the same source tree and storage roots. */
  moveBinding?: string;
  /** The arrival checkpoint precedes recycling. Only a matching batch proves the recycle committed. */
  arrived?: boolean;
  deleteBatchId?: string;
};
