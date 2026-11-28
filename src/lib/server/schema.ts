import { z } from "zod";
import { rdpProfileSchema } from "@/lib/rdp/protocol";
import { SERVER_SYNC_TARGET_AUTH_VALUES } from "@/lib/sync/target-auth";
import { MAX_SERVER_POLICY_TAGS, POLICY_TAG_REGEX } from "@/lib/command/approval-policy";

const serverTagSchema = z
  .string()
  .trim()
  .min(1, "Tag is required")
  .max(32, "Tags must be at most 32 characters");

export const serverPolicyTagSchema = z
  .string()
  .trim()
  .toLowerCase()
  .regex(POLICY_TAG_REGEX, "Policy tag must be lowercase alphanumeric (a-z, 0-9, ._:-)");

export const storagePathSchema = z
  .string()
  .trim()
  .min(1, "Storage path is required")
  .max(500, "Path is too long")
  .refine((value) => value.startsWith("/"), "Storage path must be an absolute POSIX path")
  .refine((value) => !value.includes("\0") && !value.split("/").includes(".."), "Storage path must not contain traversal segments")
  .transform((value) => "/" + value.split("/").filter((part) => part && part !== ".").join("/"))
  .refine((value) => !["/", "/proc", "/sys", "/dev"].includes(value.replace(/\/+$/, "") || "/"), "Storage path must not target a system root")
  // Omitted → the login user's own folder (see defaultStoragePath).
  .optional();

const windowsSftpPathSchema = z.string().trim().max(500)
  .refine((value) => !value || /^\/[A-Za-z]:\//.test(value) && value.slice(4).split("/").filter(Boolean).length > 0 &&
    value.slice(4).split("/").every((part, index, parts) => (part || index === parts.length - 1) && part !== "." && part !== ".." && !/[\\:*?"<>|\0]/.test(part)),
    "Use a Windows OpenSSH path such as /C:/VControlHub/Files");

const linuxServerSchema = z
  .object({
    operatingSystem: z.enum(["LINUX", "WINDOWS"]).default("LINUX"),
    name: z
      .string()
      .trim()
      .min(2, "Node name must be at least 2 characters")
      .max(64, "Node name must be at most 64 characters"),
    host: z
      .string()
      .trim()
      .min(2, "IP address or hostname is required")
      .max(255, "IP address or hostname is too long")
      // Must not be reinterpretable as an ssh CLI option (argv-injection guard).
      .refine((value) => !value.startsWith("-"), "Host must not begin with '-'")
      .refine((value) => /^[A-Za-z0-9._:\-\[\]]+$/.test(value), "Host contains invalid characters"),
    port: z.coerce
      .number()
      .int()
      .min(1, "Port must be at least 1")
      .max(65535, "Port must be at most 65535")
      .default(22),
    username: z
      .string()
      .trim()
      .max(64, "SSH username is too long")
      // Must not be reinterpretable as an ssh CLI option (argv-injection guard).
      .refine((value) => value === "" || !value.startsWith("-"), "Username must not begin with '-'")
      .refine((value) => value === "" || /^[A-Za-z0-9._@\-]+$/.test(value), "Username contains invalid characters")
      .optional()
      .default("root"),
    connectionType: z.enum(["SSH_KEY", "PASSWORD"]).default("SSH_KEY"),
    managementMode: z.enum(["DIRECT", "AGENT"]).default("DIRECT"),
    sshKeyId: z.string().trim().optional(),
    // Kept byte for byte: leading and trailing spaces can be part of a password.
    password: z.string().optional(),
    hostKeySha256: z.string().trim().max(128, "SSH host key fingerprint is too long").optional().or(z.literal("")),
    approvedHostKeySha256: z.string().trim().max(128, "SSH approved host key fingerprint is too long").optional().or(z.literal("")),
    /** UI onboarding may persist an unreachable node as disabled configuration. */
    saveAsDraftOnConnectionFailure: z.boolean().optional().default(false),
    description: z
      .string()
      .trim()
      .max(255, "Description must be at most 255 characters")
      .optional()
      .transform((value) => value || undefined),
    tags: z.array(serverTagSchema).max(20, "At most 20 tags are allowed").default([]),
    policyTags: z.array(serverPolicyTagSchema).max(MAX_SERVER_POLICY_TAGS, `At most ${MAX_SERVER_POLICY_TAGS} policy tags are allowed`).optional(),
    enableDirectGateway: z.boolean().optional().default(false),
    directGatewayProtocol: z.enum(["http", "https"]).optional().default("http"),
    directGatewayDomain: z.string().trim().max(253).optional(),
    storagePath: storagePathSchema,
    /** How sync logs in to this server as a target; omitted → follow the platform setting. */
    syncTargetAuth: z.enum(SERVER_SYNC_TARGET_AUTH_VALUES).optional(),
    costAutoSync: z.boolean().optional().default(false),
    costMonthlyAmount: z
      .string()
      .trim()
      // Decimal(12,2): at most ten digits before the point.
      .regex(/^\d{1,10}(\.\d{1,2})?$/u, "Monthly fee must be a number below 10,000,000,000 with at most 2 decimal places")
      .optional()
      .or(z.literal(""))
      .transform((value) => value || undefined),
    costCurrency: z.enum(["CNY", "USD", "EUR", "JPY", "HKD"]).optional().default("CNY"),
    costProvider: z.string().trim().max(128, "Cost provider must be at most 128 characters").optional().transform((value) => value || undefined),
  })
  .refine(
    (data) => {
      if (data.operatingSystem === "WINDOWS") return true;
      if (data.connectionType === "SSH_KEY" && !data.sshKeyId) return false;
      if (data.connectionType === "PASSWORD" && !data.password?.trim()) return false;
      return true;
    },
    { message: "SSH key connection requires selecting a key; password connection requires entering a password" },
  );

// Union keeps legacy Linux input compatible while giving Windows its own defaults.
export const createServerSchema = z.union([
  linuxServerSchema.safeExtend({ operatingSystem: z.literal("LINUX").default("LINUX") }),
  linuxServerSchema.safeExtend({
    host: rdpProfileSchema.shape.host,
    port: rdpProfileSchema.shape.port,
    username: rdpProfileSchema.shape.username,
    operatingSystem: z.literal("WINDOWS"),
    rdpPassword: rdpProfileSchema.shape.password,
    rdpDomain: rdpProfileSchema.shape.domain,
    rdpIgnoreCertificate: rdpProfileSchema.shape.ignoreCertificate,
    rdpCertificateSha256: rdpProfileSchema.shape.certificateSha256,
    windowsSftpEnabled: z.boolean().optional().default(false),
    windowsSftpPort: z.coerce.number().int().min(1).max(65535).optional().default(22),
    windowsSftpUsername: z.string().trim().min(1).max(64).optional(),
    windowsSftpPassword: z.string().min(1).max(4096).optional(),
    windowsSftpPath: windowsSftpPathSchema.optional(),
    // Windows nodes support Agent mode (installed manually via the PowerShell
    // bootstrap one-liner; there is no SSH channel to push it).
    managementMode: z.enum(["DIRECT", "AGENT"]).default("DIRECT"),
    enableDirectGateway: z.literal(false).default(false),
    connectionType: z.literal("PASSWORD").default("PASSWORD"),
    sshKeyId: z.never().optional(),
    password: z.never().optional(),
  }).superRefine((data, ctx) => {
    if (data.rdpCertificateSha256 && data.rdpIgnoreCertificate) ctx.addIssue({ code: "custom", message: "Certificate pinning cannot be combined with ignore certificate", path: ["rdpIgnoreCertificate"] });
    if (data.windowsSftpEnabled) {
      if (!data.windowsSftpUsername) ctx.addIssue({ code: "custom", message: "SFTP username is required", path: ["windowsSftpUsername"] });
      if (!data.windowsSftpPassword) ctx.addIssue({ code: "custom", message: "SFTP password is required", path: ["windowsSftpPassword"] });
      if (!data.windowsSftpPath) ctx.addIssue({ code: "custom", message: "SFTP root path is required", path: ["windowsSftpPath"] });
    }
  }),
]);
export type CreateServerInput = z.input<typeof createServerSchema>;
export type CreateServerPayload = z.output<typeof createServerSchema>;
