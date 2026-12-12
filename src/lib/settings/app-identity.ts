const DEFAULT_APP_NAME = "VControlHub";

function slugifyAppName(value: string) {
  const slug = value
    .trim()
    .toLowerCase()
    .replace(/[^a-z0-9]+/g, "-")
    .replace(/^-+|-+$/g, "");
  return slug || DEFAULT_APP_NAME;
}

export function getAppName(env: NodeJS.ProcessEnv = process.env) {
  return env.APP_NAME?.trim() || DEFAULT_APP_NAME;
}

export function getAppSlug(env: NodeJS.ProcessEnv = process.env) {
  return slugifyAppName(env.APP_SLUG || env.APP_NAME || DEFAULT_APP_NAME);
}
