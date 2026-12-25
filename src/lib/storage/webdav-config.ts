import { z } from "zod";

const singleLine = /^[^\r\n\0]*$/;
const secret = z.string().max(4096).regex(singleLine);
const configFields = z.object({
  url: z.string().max(2048).refine((value) => {
    try {
      const url = new URL(value);
      return /^https:\/\//i.test(value) && url.protocol === "https:" && Boolean(url.hostname)
        && !url.username && !url.password && !/[?#]/.test(value)
        && !/[\\\s\u0000-\u001f\u007f]/.test(value);
    } catch { return false; }
  }, "WebDAV requires an HTTPS URL without embedded credentials, query or fragment"),
  authType: z.enum(["basic", "bearer"]),
  username: secret.refine(value => !value.includes(":")).optional(),
  password: secret.optional(),
  token: z.string().max(4096).regex(singleLine, "Invalid bearer token").optional(),
}).strict();

function requireCredentials(value: z.infer<typeof configFields>, ctx: z.RefinementCtx) {
  if (value.authType === "basic" && (!value.username || !value.password || value.token !== undefined)) {
    ctx.addIssue({ code: "custom", message: "WebDAV basic authentication requires username and password" });
  }
  if (value.authType === "bearer" && (!value.token?.trim() || value.username !== undefined || value.password !== undefined)) {
    ctx.addIssue({ code: "custom", message: "WebDAV bearer authentication requires a token" });
  }
}

// PATCH may omit an unchanged secret. Validate the complete configuration after merging it.
export const webdavConfigSchema = configFields.extend({
  url: z.string().trim().pipe(configFields.shape.url),
  username: z.string().trim().max(255).pipe(configFields.shape.username.unwrap()).optional(),
});
export const completeWebdavConfigSchema = webdavConfigSchema.superRefine(requireCredentials);

const savedConfig = configFields.superRefine(requireCredentials);
export function parseSavedWebdavConfig(input: unknown) {
  // compat(remove by 2027-06-30): migrate encrypted adapter settings with an endpoint field before removing the alias.
  if (input && typeof input === "object" && "endpoint" in input && !("url" in input)) {
    const { endpoint, ...rest } = input;
    return savedConfig.safeParse({ ...rest, url: endpoint });
  }
  return savedConfig.safeParse(input);
}
