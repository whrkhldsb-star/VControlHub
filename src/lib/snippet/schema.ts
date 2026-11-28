import { z } from "zod";

import { idQuerySchema } from "@/lib/http/parse-search-params";

export const SNIPPET_OS_DIALECTS = ["ANY", "LINUX", "WINDOWS"] as const;
export type SnippetOsDialectValue = (typeof SNIPPET_OS_DIALECTS)[number];
export const snippetOsDialectSchema = z.enum(SNIPPET_OS_DIALECTS);

export const SNIPPET_TARGET_OS_VALUES = ["LINUX", "WINDOWS"] as const;
export type SnippetTargetOs = (typeof SNIPPET_TARGET_OS_VALUES)[number];
export const snippetTargetOsSchema = z.enum(SNIPPET_TARGET_OS_VALUES);

const queryBoolFlagSchema = z
  .union([z.boolean(), z.enum(["1", "0", "true", "false"])])
  .transform((value) => value === true || value === "1" || value === "true");

/* ── GET /api/snippets ────────────────────────────────────────────────── */

export const listSnippetsQuerySchema = z.object({
  q: z.string().trim().min(1).max(120).optional(),
  language: z.string().trim().min(1).max(40).optional(),
  osDialect: snippetOsDialectSchema.optional(),
  targetOs: snippetTargetOsSchema.optional(),
  showAllOs: queryBoolFlagSchema.optional(),
});

/* ── POST /api/snippets ───────────────────────────────────────────────── */

export const createSnippetSchema = z.object({
  title: z.string().trim().min(1, "Title is required").max(120, "Title must be at most 120 characters"),
  content: z.string().min(1, "Content is required").max(200_000),
  language: z.string().trim().min(1).max(40).optional(),
  osDialect: snippetOsDialectSchema.optional(),
  description: z.string().max(500, "Description must be at most 500 characters").optional(),
  tags: z.array(z.string().max(40)).max(20, "At most 20 tags are allowed").optional(),
  isPrivate: z.boolean().optional(),
});

/* ── PATCH /api/snippets ──────────────────────────────────────────────── */

export const updateSnippetSchema = z
  .object({
    id: z.string().trim().min(1, "Snippet ID is required"),
    title: z.string().trim().min(1).max(120).optional(),
    content: z.string().min(1).max(200_000).optional(),
    language: z.string().trim().min(1).max(40).optional(),
    osDialect: snippetOsDialectSchema.optional(),
    description: z.string().max(500).optional(),
    tags: z.array(z.string().max(40)).max(20).optional(),
    isPrivate: z.boolean().optional(),
  })
  .refine(
    (data) =>
      data.title !== undefined ||
      data.content !== undefined ||
      data.language !== undefined ||
      data.osDialect !== undefined ||
      data.description !== undefined ||
      data.tags !== undefined ||
      data.isPrivate !== undefined,
    { message: "At least one update field must be provided", path: [] },
  );

/* ── DELETE /api/snippets ─────────────────────────────────────────────── */

export const deleteSnippetQuerySchema = idQuerySchema;
