import { z } from "zod";

export const imageBatchSchema = z.object({
  action: z.enum(["delete", "moveAlbum", "setPublic", "setPrivate"]),
  ids: z.array(z.string()).min(1).max(100),
  album: z.string().trim().max(128).optional(),
});

export const publishImageSchema = z.object({
  makePublic: z.boolean().optional(),
  storageNodeId: z.string().min(1),
  relativePath: z.string().min(1),
  filename: z.string().optional(),
  album: z.string().trim().max(128).optional(),
});

export const imageListQuerySchema = z.object({
  album: z.string().trim().min(1).optional(),
  q: z.string().trim().min(1).optional(),
  page: z.coerce.number().int().min(1).max(1_000_000).default(1),
  limit: z.coerce.number().int().min(1).max(100).default(30),
  all: z
    .string()
    .optional()
    .transform((value) => value === "true"),
});
