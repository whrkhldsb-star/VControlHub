import { z } from "zod";

import { USER_DISPLAY_NAME_MAX } from "./limits";

/* ── POST /api/users ─────────────────────────────────────────────────── */

export const createUserSchema = z.object({
  username: z
    .string()
    .trim()
    .min(2, "Username must be at least 2 characters")
    .max(40, "Username must be at most 40 characters")
    .regex(/^[A-Za-z0-9_.-]+$/, "Username can only contain letters, numbers, underscores, dots, and hyphens"),
  password: z.string().min(8, "Password must be at least 8 characters").max(128, "Password must be at most 128 characters"),
  displayName: z.string().trim().max(80, "Display name must be at most 80 characters").optional(),
  /** A platform administrator, or a customer account with its identity template. */
  account: z.discriminatedUnion("type", [
    z.object({ type: z.literal("admin") }),
    z.object({ type: z.literal("customer"), teamId: z.string().trim().min(1), identityTemplateId: z.string().trim().min(1).nullable().optional() }),
  ]),
});

/* ── PATCH /api/users ────────────────────────────────────────────────── */

export { USER_DISPLAY_NAME_MAX };

/**
 * `reset_2fa` turns two-factor authentication off for an account whose owner lost the authenticator and the recovery codes.
 * `unlock_login` lifts the account's sign-in lockouts (the account-wide one could otherwise only be waited out).
 * `update_display_name` changes the name the console shows for the account (`displayName`; empty shows the username).
 */
export const USER_PATCH_ACTIONS = ["disable", "enable", "reset_password", "reset_2fa", "unlock_login", "update_display_name"] as const;

export const updateUserSchema = z
  .object({
    userId: z.string().trim().min(1, "Missing user ID"),
    action: z.enum(USER_PATCH_ACTIONS, { message: "Unsupported action" }).optional(),
    newPassword: z
      .string()
      .min(8, "New password must be at least 8 characters")
      .max(128, "New password must be at most 128 characters")
      .optional(),
    displayName: z
      .string()
      .trim()
      // The sentence is a literal: the Chinese one is found by it (schema-copy.ts).
      .max(USER_DISPLAY_NAME_MAX, "Display name must be at most 80 characters")
      // A line break or another control character would break every list and audit row that shows the name.
      .regex(/^[^\p{Cc}]*$/u, "Display name cannot contain control characters")
      .optional(),
  })
  .refine(
    (data) =>
      data.action !== undefined ||
      data.newPassword !== undefined,
    { message: "At least one update field must be provided", path: [] },
  )
  // reset_password 必须带 newPassword
  .refine(
    (data) => data.action !== "reset_password" || Boolean(data.newPassword),
    { message: "reset_password must provide newPassword", path: ["newPassword"] },
  )
  // update_display_name says what the name becomes ("" clears it).
  .refine(
    (data) => data.action !== "update_display_name" || data.displayName !== undefined,
    { message: "update_display_name must provide displayName", path: ["displayName"] },
  );
