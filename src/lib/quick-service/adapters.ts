/**
 * App Source Adapters — fetch & normalize third-party app catalogs
 * into our internal ServiceTemplate format.
 *
 * Each adapter:
 *   1. Fetches raw data from the source URL
 *   2. Normalizes entries to NormalizedApp format
 *   3. De-duplicates against the local SERVICE_CATALOG
 */

import { SERVICE_CATALOG } from "./catalog";
import { createLogger } from "@/lib/logging";
import { BusinessError, ValidationError } from "@/lib/errors";
import { t } from "@/lib/i18n/service-translations";
import { isValidTcpPort } from "@/lib/runtime/listen-port";
import {
  assertPublicBaseUrlResolvesPublic,
  normalizePublicHttpUrl,
} from "@/lib/storage/direct-access-url";
import { fetchWithPinnedDns } from "@/lib/security/pinned-fetch";
import {
  readResponseTextLimited,
  ResponseBodyTooLargeError,
} from "@/lib/http/response-body";

const logger = createLogger("app-source:adapters");
const APP_SOURCE_TIMEOUT_MS = 20_000;
const APP_SOURCE_MAX_BYTES = 5 * 1024 * 1024;
const APP_SOURCE_MAX_APPS = 5_000;

function sourceSlug(value: string) {
  const slug = value.toLowerCase().replace(/[^a-z0-9]+/g, "-").replace(/^-+|-+$/g, "");
  if (!slug) throw new ValidationError(t("backend.quick-service.appSourceUnsafeName"));
  return slug.slice(0, 64);
}

async function fetchCatalogJson(url: string): Promise<unknown> {
  // Pinned dispatch: callers validated the source URL resolves publicly;
  // connect to the verified address instead of re-resolving (rebinding).
  const res = await fetchWithPinnedDns(url, {
    method: "GET",
    redirect: "error",
    signal: AbortSignal.timeout(APP_SOURCE_TIMEOUT_MS),
    headers: { Accept: "application/json" },
  });
  if (!res.ok) {
    let errorText = "";
    try {
      errorText = await readResponseTextLimited(res, 16 * 1024);
    } catch {
      // The body helper cancels oversized/error streams; preserve the HTTP status.
    }
    throw new BusinessError(t("backend.quick-service.appSourceHttpError", {
      status: res.status,
      detail: errorText ? `: ${errorText.slice(0, 300)}` : "",
    }));
  }
  const declaredSize = Number(res.headers.get("content-length"));
  if (Number.isFinite(declaredSize) && declaredSize > APP_SOURCE_MAX_BYTES) {
    await res.body?.cancel().catch(() => undefined);
    throw new BusinessError(t("backend.quick-service.appSourceResponseTooLarge"));
  }
  let text: string;
  try {
    text = await readResponseTextLimited(res, APP_SOURCE_MAX_BYTES);
  } catch (error) {
    if (error instanceof ResponseBodyTooLargeError) {
      throw new BusinessError(t("backend.quick-service.appSourceResponseTooLarge"));
    }
    throw error;
  }
  try {
    return JSON.parse(text);
  } catch {
    throw new BusinessError(t("backend.quick-service.appSourceInvalidJson"));
  }
}

/* ── Shared types ──────────────────────────────────────────────── */

export interface NormalizedApp {
  slug: string;
  name: string;
  category: string;
  icon: string;
  description: string;
  image: string;
  defaultPort: number;
  internalPort?: number;
  path: string;
  envJson: Record<string, string>;
  volumesJson: Array<{ host: string; container: string }>;
  command?: string;
  extraPorts?: Array<{ host: number; container: number }>;
  /** Source-specific version tag for change detection */
  sourceVersion?: string;
  /** Original raw data for debugging */
  rawJson?: string;
  /** Source name prefix (e.g. "linuxserver") */
  sourceName: string;
  /** Stars/popularity metric */
  stars?: number;
  /** Monthly pulls metric */
  monthlyPulls?: number;
}

/* ── Category mapping ──────────────────────────────────────────── */

const CATEGORY_MAP: Record<string, string> = {
  // LSIO categories → our categories
  "Content Management": "blog",
  "Media Servers": "media",
  "Media Servers,Music": "media",
  Music: "media",
  Photos: "media",
  Books: "media",
  "Media Management": "media",
  "Productivity": "notes",
  "Other": "other",
  "Network,DNS": "network",
  Network: "network",
  DNS: "network",
  Monitoring: "network",
  "Web Tools": "devtools",
  "Web Tools,Automation": "devtools",
  Automation: "devtools",
  Programming: "devtools",
  "Home Automation": "devtools",
  "3D Printing": "devtools",
  Finance: "other",
  Games: "other",
  Chat: "other",
  Science: "other",
  FTP: "storage",
  "File Browser": "storage",
  "Cloud": "storage",
  "Backup": "storage",
  "Download": "storage",
  "Password": "devtools",
  "Authentication": "devtools",
  Family: "other",
  Documents: "notes",
  "Audio Processing": "media",
  "Video": "media",
  "3D Modeling": "devtools",
  "Web Browser": "other",
};

function mapCategory(raw: string): string {
  // Try exact match first
  if (CATEGORY_MAP[raw]) return CATEGORY_MAP[raw];
  // Try substring match (categories can be comma-separated)
  for (const [key, val] of Object.entries(CATEGORY_MAP)) {
    if (raw.includes(key)) return val;
  }
  return "other";
}

/* ── LSIO Category → emoji icon ─────────────────────────────── */

const CATEGORY_ICONS: Record<string, string> = {
  storage: "☁️",
  media: "🎬",
  devtools: "🔧",
  notes: "📝",
  network: "🌐",
  blog: "✍️",
  other: "📦",
};

/* ── LinuxServer.io Adapter ──────────────────────────────────── */

interface LSIOImage {
  name: string;
  description: string;
  category: string;
  project_logo: string;
  project_url: string;
  github_url: string;
  version: string;
  stable: boolean;
  deprecated: boolean;
  stars: number;
  monthly_pulls: number;
  tags: Array<{ tag: string; desc: string }>;
  config?: {
    ports?: Array<{ external: string; internal: string; optional?: boolean }>;
    volumes?: Array<{ path: string; optional?: boolean }>;
  };
}

interface LSIOResponse {
  status: string;
  data: {
    repositories: {
      linuxserver: LSIOImage[];
    };
  };
}

/**
 * A TCP port from LinuxServer's port fields: "8080" or "8080/tcp". UDP ports
 * ("51820/udp") are not a web entry. Images such as WireGuard, Luanti and
 * syslog-ng declare them, and reading the suffix as a number left them with
 * no port at all: the mapping below crashed and the whole catalogue sync failed.
 */
function lsioTcpPort(raw: unknown): number | null {
  const match = /^(\d+)(?:\/(tcp|udp))?$/i.exec(String(raw ?? "").trim());
  if (!match || (match[2] && match[2].toLowerCase() !== "tcp")) return null;
  const port = Number(match[1]);
  return isValidTcpPort(port) ? port : null;
}

function lsioTcpPorts(img: LSIOImage): Array<{ host: number; container: number }> {
  return (img.config?.ports ?? []).flatMap((port) => {
    const host = lsioTcpPort(port.external);
    const container = lsioTcpPort(port.internal);
    return host !== null && container !== null ? [{ host, container }] : [];
  });
}

type SourceSnapshot = { apps: NormalizedApp[]; complete: boolean; rejected?: number };

async function fetchLinuxServer(url: string, sourceName: string): Promise<SourceSnapshot> {
  const data = (await fetchCatalogJson(url)) as LSIOResponse;
  // Not a catalogue (an error body with HTTP 200, a changed format) is a
  // failed sync: read as an empty catalogue it deleted every app of the source.
  const images = data?.data?.repositories?.linuxserver;
  if (!Array.isArray(images)) throw new BusinessError(t("backend.quick-service.appSourceNotCatalogue"));
  const prefix = sourceSlug(sourceName);

  // Build set of local catalog slugs to de-duplicate
  const localSlugs = new Set(SERVICE_CATALOG.map((t) => t.slug));
  // Also de-duplicate by image name (e.g. "linuxserver/jellyfin" vs our "jellyfin")
  const localImages = new Set(SERVICE_CATALOG.map((t) => t.image.toLowerCase()));

  const page = images.slice(0, APP_SOURCE_MAX_APPS);
  // Only recognizable releases can be intentionally excluded by the policy filters below.
  const releases = page.filter(img => img && typeof img.name === "string" && img.name.trim()
    && typeof img.stable === "boolean" && (img.deprecated == null || typeof img.deprecated === "boolean"));
  const rejected = page.length - releases.length;
  const apps = releases
    .filter((img) => img.stable && !img.deprecated)
    // Quick services need a declared TCP web port. Images without one are
    // CLI/base images (or UDP services) and cannot provide a useful
    // one-click browser entry.
    .filter((img) => lsioTcpPorts(img).length > 0)
    .filter((img) => {
      // Skip if we already have this locally
      if (localSlugs.has(img.name)) return false;
      const imageName = `lscr.io/linuxserver/${img.name}:latest`.toLowerCase();
      if (localImages.has(imageName)) return false;
      // Also check if image name matches a local catalog entry
      for (const local of SERVICE_CATALOG) {
        if (local.image.toLowerCase().includes(`/${img.name}:`)) return false;
      }
      return true;
    })
    .map((img): NormalizedApp => {
      const category = mapCategory(img.category);
      const ports = lsioTcpPorts(img);
      const primaryPort = ports[0]!;
      const extraPorts = ports.slice(1);
      const slug = `${prefix}-${sourceSlug(img.name)}`;
      const volumes = (img.config?.volumes ?? [])
        .filter((volume) => volume.path?.startsWith("/"))
        .map((volume) => ({ host: `/opt/${slug}${volume.path}`, container: volume.path }));
      return {
        slug,
        name: img.name
          .replace(/-/g, " ")
          .replace(/\b\w/g, (c) => c.toUpperCase()),
        category,
        icon: CATEGORY_ICONS[category] ?? "📦",
        description: img.description?.substring(0, 200) || "",
        image: `lscr.io/linuxserver/${img.name}:latest`,
        defaultPort: primaryPort.host,
        internalPort: primaryPort.container,
        path: "/",
        envJson: { PUID: "1000", PGID: "1000" },
        volumesJson: volumes,
        extraPorts,
        sourceVersion: img.version,
        sourceName,
        stars: img.stars,
        monthlyPulls: img.monthly_pulls,
        rawJson: JSON.stringify({
          name: img.name,
          github_url: img.github_url,
          project_url: img.project_url,
          project_logo: img.project_logo,
          category: img.category,
          tags: img.tags,
          // The table has no column for these two; the catalogue reads them back from here.
          stars: img.stars,
          monthly_pulls: img.monthly_pulls,
        }),
      };
    })
    .filter((app) => !/altus|chromium|firefox|chrome|desktop/i.test(app.slug));
  return { apps, complete: images.length <= APP_SOURCE_MAX_APPS && rejected === 0, ...(rejected > 0 && { rejected }) };
}

/* ── Custom JSON Adapter (generic) ───────────────────────────── */

/**
 * Generic JSON adapter for sources that serve a JSON array of app definitions.
 * Expected format: array of objects with at least { name, image } fields.
 */
async function fetchGenericJSON(url: string, sourceName: string): Promise<SourceSnapshot> {
  const data = await fetchCatalogJson(url) as Record<string, unknown> | unknown[];

  const apps: NormalizedApp[] = [];
  const record = Array.isArray(data) ? null : data;
  const candidateItems = Array.isArray(data) ? data : record?.apps ?? record?.data;
  if (!Array.isArray(candidateItems)) throw new BusinessError(t("backend.quick-service.appSourceNotCatalogue"));
  const items = candidateItems.slice(0, APP_SOURCE_MAX_APPS);
  const prefix = sourceSlug(sourceName);

  for (const item of items) {
    if (!item || typeof item !== "object") continue;
    const row = item as Record<string, unknown>;
    if (typeof row.name !== "string" || typeof row.image !== "string" || !row.name.trim() || !row.image.trim()) continue;
    const slug = `${prefix}-${sourceSlug(typeof row.slug === "string" ? row.slug : row.name)}`;
    // Shapes are checked here, not trusted: a volume entry must be
    // {host, container} strings with the host under the service's own data
    // directory; anything else is rewritten to /opt/<slug>/… as the LinuxServer
    // adapter already does. Env values are strings; ports are TCP ports.
    const rawVolumes = Array.isArray(row.volumesJson) ? row.volumesJson : Array.isArray(row.volumes) ? row.volumes : [];
    const volumesJson = rawVolumes.flatMap((entry): NormalizedApp["volumesJson"] => {
      if (!entry || typeof entry !== "object") return [];
      const { host, container } = entry as { host?: unknown; container?: unknown };
      if (typeof container !== "string" || !container.startsWith("/") || container.includes("..")) return [];
      const declaredHost = typeof host === "string" && host.startsWith("/") && !host.includes("..") ? host.replace(/\/+$/, "") : "";
      const ownRoot = new RegExp(`^/(opt|srv)/${slug.replace(/[.*+?^${}()|[\]\\]/g, "\\$&")}(/|$)`);
      const safeHost = ownRoot.test(declaredHost) ? declaredHost : `/opt/${slug}${container.replace(/\/+$/, "") || ""}`;
      return [{ host: safeHost, container }];
    });
    const rawEnv = row.envJson && typeof row.envJson === "object" && !Array.isArray(row.envJson) ? row.envJson : row.env && typeof row.env === "object" && !Array.isArray(row.env) ? row.env : {};
    const envJson = Object.fromEntries(
      Object.entries(rawEnv as Record<string, unknown>)
        .filter(([key, value]) => /^[A-Za-z_][A-Za-z0-9_]*$/.test(key) && (typeof value === "string" || typeof value === "number" || typeof value === "boolean"))
        .map(([key, value]) => [key, String(value)]),
    );
    const tcpPort = (value: unknown) => (typeof value === "number" && Number.isInteger(value) && value >= 1 && value <= 65_535 ? value : undefined);
    apps.push({
      slug,
      name: typeof row.displayName === "string" ? row.displayName : row.name,
      category: mapCategory(typeof row.category === "string" ? row.category : "other"),
      icon: typeof row.icon === "string" ? row.icon : CATEGORY_ICONS[mapCategory(typeof row.category === "string" ? row.category : "other")] || "📦",
      description: typeof row.description === "string" ? row.description.slice(0, 500) : "",
      image: row.image,
      defaultPort: tcpPort(row.defaultPort) ?? tcpPort(row.port) ?? 8080,
      internalPort: tcpPort(row.internalPort),
      path: typeof row.path === "string" && row.path.startsWith("/") ? row.path.slice(0, 200) : "/",
      envJson,
      volumesJson,
      command: typeof row.command === "string" && row.command.length <= 2000 ? row.command : undefined,
      sourceName,
      rawJson: JSON.stringify(row).substring(0, 4000),
    });
  }
  const rejected = items.length - apps.length;
  return { apps, complete: apps.length === candidateItems.length, ...(rejected > 0 && { rejected }) };
}

/* ── Adapter registry ─────────────────────────────────────────── */

const ADAPTERS: Record<string, (url: string, sourceName: string) => Promise<SourceSnapshot>> = {
  linuxserver: fetchLinuxServer,
  json: fetchGenericJSON,
  github: fetchGenericJSON, // For now, GitHub raw JSON falls through to generic
};

/**
 * Fetch apps from a source using the appropriate adapter.
 */
export async function fetchSourceApps(
  sourceName: string,
  sourceType: string,
  url: string,
): Promise<SourceSnapshot> {
  const adapter = ADAPTERS[sourceType] || ADAPTERS["json"]!;
  try {
    const safeUrl = normalizePublicHttpUrl(url);
    await assertPublicBaseUrlResolvesPublic(new URL(safeUrl).origin);
    const apps = await adapter(safeUrl, sourceName);
    logger.info(`Fetched ${apps.apps.length} apps from ${sourceName} (${sourceType})`);
    return apps;
  } catch (err) {
    logger.error(`Failed to fetch from ${sourceName}: ${err}`);
    throw err;
  }
}
