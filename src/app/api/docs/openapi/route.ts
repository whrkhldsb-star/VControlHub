import { jsonResponse } from "@/lib/http/json-response";
/**
 * OpenAPI/Swagger spec generator — produces locale-aware spec.
 * GET /api/docs/openapi
 */
import { listTokenOperations, tokenInputHint } from "@/lib/openapi/token-operations";
import { getSessionCookieName } from "@/lib/auth/session";
import { backupDownloadParameter, backupGetContent, backupPostContract, machineContracts } from "@/lib/openapi/contracts";

import { withApiRoute } from "@/lib/auth/api-guard";
import { t } from "@/lib/i18n/translations";
import { getServerLocale } from "@/lib/i18n/server-locale-cookie";
import { davPermissions } from "@/lib/openapi/webdav";
import { confirmationFor } from "@/lib/operations/confirmation";
import { routeAction } from "@/lib/operations/tool-groups";
import routeCatalog from "@/generated/route-catalog.json";

type TFunction = (key: string, vars?: Record<string, string | number>) => string;

type CatalogRoute = {
  path: string;
  methods: string[];
  guardMode: string;
  methodPermissionGroups: Partial<Record<string, string[][]>>;
};

type OpenApiOperation = Record<string, unknown>;
type OpenApiPathItem = Record<string, OpenApiOperation>;

const contracts: typeof machineContracts = {
  ...machineContracts,
  "/itsm/events": {
    post: {
      requestBody: { required: true, content: { "application/json": { schema: {
        type: "object", additionalProperties: false, required: ["eventId", "received"],
        properties: { eventId: { type: "string", minLength: 1, maxLength: 256 }, received: { type: "boolean" } },
      } } } },
    },
  },
};

function toOpenApiPath(catalogPath: string): string {
  return catalogPath
    .replace(/^\/api/, "")
    .replace(/\[\[\.\.\.([^\]]+)\]\]/g, "{$1}")
    .replace(/\[\.\.\.([^\]]+)\]/g, "{$1}")
    .replace(/\[([^\]]+)\]/g, "{$1}") || "/";
}

function generatedTag(path: string): string {
  const segment = path.split("/").filter(Boolean)[0] ?? "system";
  return segment
    .split("-")
    .map((part) => part.charAt(0).toUpperCase() + part.slice(1))
    .join(" ");
}

function permissionExpression(groups: string[][]) {
  return groups.map(group => group.length > 1 ? "(" + group.join(" ∨ ") + ")" : group[0]).join(" ∧ ");
}

const tokenOperations = new Map(listTokenOperations().map(operation => [operation.method + " " + operation.path, operation]));

function operationAuth(route: CatalogRoute, method: string, path: string, groups: string[][], tr: TFunction) {
  const cookie = { cookieAuth: [] };
  const bearer = { apiTokenAuth: [] };
  if (path.startsWith("/agent/v1/")) {
    return { security: [{ agentTokenAuth: [] }], label: tr("openapiSpec.generated.agentAuth") };
  }
  if (path.startsWith("/itsm/inbound/")) {
    return { security: [{ webhookSignature: [] }], label: tr("openapiSpec.generated.webhookSignature") };
  }
  if (path.startsWith("/webdav/")) {
    if (method === "OPTIONS") return { security: [], label: tr("openapiSpec.generated.public") };
    return {
      security: [{ basicAuth: [] }, bearer],
      label: tr("openapiSpec.generated.dav", {
        scopes: permissionExpression(groups) || tr("openapiSpec.generated.davOverride"),
      }),
    };
  }
  if (path === "/status" || path.startsWith("/status/")) {
    return { security: [], label: tr("openapiSpec.generated.public") };
  }
  // A token only, never a session: each JSON-RPC tool checks the scopes of the REST route it stands for.
  if (path === "/mcp") {
    return { security: method === "POST" ? [bearer] : [], label: tr("openapiSpec.generated.mcp") };
  }
  if (route.guardMode === "public" || route.guardMode === "login") {
    return { security: [], label: tr("openapiSpec.generated.routeCredential") };
  }
  if (path === "/images/{id}/file") {
    return { security: [{}, cookie, bearer], label: tr("openapiSpec.generated.image") };
  }

  const operation = tokenOperations.get(method + " " + route.path);
  if (!operation) return { security: [cookie], label: tr("openapiSpec.generated.authenticated") };
  return {
    security: [cookie, bearer],
    label: path === "/storage/nodes" && method === "GET"
      ? tr("openapiSpec.generated.storageNodes")
      : tr("openapiSpec.generated.sessionOrToken", { scopes: permissionExpression(operation.scopeGroups) }),
  };
}

function generatedOperation(method: string, routePath: string, tr: TFunction): OpenApiOperation {
  const path = toOpenApiPath(routePath);
  const parameters = Array.from(path.matchAll(/\{([^}]+)\}/g), ([, name]) => ({
    name,
    in: "path",
    required: true,
    schema: { type: "string" },
  }));
  if (path.startsWith("/webdav/") && method === "POST") parameters.push({
    name: "X-HTTP-Method-Override", in: "header", required: true, schema: { type: "string" },
  });
  const confirmation = confirmationFor(method, routePath);
  const receipt = confirmation ? [
    { name: confirmation.revisionHeader, in: "header", required: false, schema: { type: "string", pattern: "^[a-f0-9]{64}$" } },
    { name: confirmation.acknowledgementHeader, in: "header", required: false, schema: { type: "string", enum: ["0", "1"] } },
  ] : [];
  return {
    tags: [generatedTag(path)],
    summary: `${method} ${path}`,
    ...(path.startsWith("/webdav/") && method === "POST" ? {
      "x-http-method-override": Object.fromEntries(Object.entries(davPermissions).map(([verb, permissions]) => [verb, {
        security: verb === "OPTIONS" ? [] : [{ basicAuth: [] }, { apiTokenAuth: [] }], permissions,
        ...(verb === "MOVE" ? { overwritePermissions: davPermissions.DELETE } : {}),
      }])),
    } : {}),
    ...(parameters.length + receipt.length > 0 ? { parameters: [...parameters, ...receipt] } : {}),
    responses: {
      "2XX": { description: tr("openapiSpec.generated.success") },
      "400": { description: tr("openapiSpec.generated.badRequest") },
      "401": { description: tr("openapiSpec.generated.unauthorized") },
      "403": { description: tr("openapiSpec.generated.forbidden") },
    },
  };
}

function buildCatalogPaths(
  detailedPaths: Record<string, OpenApiPathItem>,
  tr: TFunction,
): Record<string, OpenApiPathItem> {
  const paths: Record<string, OpenApiPathItem> = {};
  for (const route of routeCatalog.apiRoutes as CatalogRoute[]) {
    const path = toOpenApiPath(route.path);
    const item: OpenApiPathItem = {};
    for (const method of route.methods) {
      const key = method.toLowerCase();
      const base = detailedPaths[path]?.[key] ?? generatedOperation(method, route.path, tr);
      const contract = contracts[path]?.[key];
      const groups = (path.startsWith("/webdav/") ? davPermissions[method] : route.methodPermissionGroups[method]) ?? [];
      const expression = permissionExpression(groups);
      const auth = operationAuth(route, method, path, groups, tr);
      const token = tokenOperations.get(method + " " + route.path);
      const inputHint = token && tokenInputHint(token);
      const action = token && routeAction(token);
      // Here the catalog's permission applies only to the list; the operation describes each branch itself.
      const permissionLabel = path === "/backups" && key === "get" ? "" : expression && tr("openapiSpec.generated.permissions", { permissions: expression });
      item[key] = {
        ...base, ...contract, security: auth.security,
        ...(token && { "x-vcontrolhub-token-scope-groups": token.scopeGroups }),
        ...(inputHint && { "x-vcontrolhub-token-input-hint": inputHint }),
        ...(action && { "x-vcontrolhub-action": action }),
        ...(token?.requiresUnattended && { "x-vcontrolhub-token-approval-mode": "never" }),
        ...(path === "/servers/{id}/vps-backup/records/{recordId}/download" ? { "x-vcontrolhub-server-access": "fileRead" } : {}),
        "x-vcontrolhub-contract": contract ? "documented" : "catalog",
        "x-vcontrolhub-permissions": groups.flat(),
        "x-vcontrolhub-permission-groups": groups,
        description: [auth.label, base.description, permissionLabel, tr(contract ? "openapiSpec.generated.documented" : "openapiSpec.generated.catalog")].filter(Boolean).join(" "),
      };
    }
    paths[path] = item;
  }
  return paths;
}

function operationSummary(t: TFunction) {
  return (tag: string, operation: string) => ({
    tags: [t(`openapiSpec.tags.${tag}.name`)],
    summary: t(`openapiSpec.paths.${operation}.summary`),
    responses: { "200": { description: t(`openapiSpec.paths.${operation}.responses.200`) } },
  });
}

function objectBody(mediaType: string, required: string[], properties: Record<string, unknown>) {
  const schema = { type: "object", required, properties };
  return { required: true, content: { [mediaType]: { schema } } };
}

function accountAndStoragePaths(t: TFunction) {
  const summary = operationSummary(t);
  const factorProof = {
    required: true,
    content: { "application/json": { schema: { oneOf: [
      { type: "object", additionalProperties: false, required: ["code"], properties: { code: { type: "string", minLength: 1 } } },
      { type: "object", additionalProperties: false, required: ["currentPassword"], properties: {
        currentPassword: { type: "string", format: "password", minLength: 1, maxLength: 128, description: t("openapiSpec.factorGrace") },
      } },
    ] } } },
  };
  return {
    "/login": {
      post: {
        tags: [t("openapiSpec.tags.auth.name")],
        summary: t("openapiSpec.paths./login.post.summary"),
        requestBody: objectBody("application/x-www-form-urlencoded", ["username", "password"], {
          username: { type: "string" },
          password: { type: "string" },
          next: { type: "string", description: t("openapiSpec.paths./login.post.parameters.next") },
          remember: { type: "string", enum: ["on", "true", "1"], description: t("openapiSpec.paths./login.post.parameters.remember") },
        }),
        responses: {
          "303": { description: t("openapiSpec.paths./login.post.responses.303") },
          "413": { description: t("openapiSpec.paths./login.post.responses.413") },
        },
      },
    },
    "/auth/signout": { post: summary("auth", "/auth/signout.post") },
    "/auth/2fa/setup": { post: {
      ...summary("auth", "/auth/2fa/setup.post"),
      requestBody: objectBody("application/json", ["currentPassword"], {
        currentPassword: { type: "string", format: "password", minLength: 1, maxLength: 128 },
      }),
    } },
    "/auth/2fa/enable": {
      post: {
        ...summary("auth", "/auth/2fa/enable.post"),
        requestBody: objectBody("application/json", ["code", "enrollmentToken"], {
          code: { type: "string" },
          // Signed ticket from POST /auth/2fa/setup.
          enrollmentToken: { type: "string" },
        }),
      },
    },
    "/auth/2fa/disable": {
      post: {
        ...summary("auth", "/auth/2fa/disable.post"),
        requestBody: factorProof,
      },
    },
    "/auth/2fa/recovery-codes": { post: { ...summary("auth", "/auth/2fa/recovery-codes.post"), requestBody: factorProof } },
    "/servers/monitor": {
      get: {
        ...summary("servers", "/servers/monitor.get"),
        parameters: [{
          name: "serverId", in: "query", required: true, schema: { type: "string" },
          description: t("openapiSpec.paths./servers/monitor.get.parameters.serverId"),
        }],
      },
    },
    "/storage/local": {
      get: {
        ...summary("files", "/storage/local.get"),
        parameters: [{
          name: "nodeId", in: "query", required: true, schema: { type: "string" },
        }, {
          name: "path", in: "query", required: true, schema: { type: "string" },
          description: t("openapiSpec.paths./storage/local.get.parameters.path"),
        }],
      },
    },
    "/storage/sftp": { get: summary("files", "/storage/sftp.get") },
    "/downloads": {
      get: summary("downloads", "/downloads.get"),
      post: summary("downloads", "/downloads.post"),
    },
    "/images/upload": {
      post: {
        tags: [t("openapiSpec.tags.imageBed.name")],
        summary: t("openapiSpec.paths./images/upload.post.summary"),
        requestBody: objectBody("multipart/form-data", ["file"], { file: { type: "string", format: "binary" } }),
        responses: { "201": { description: t("openapiSpec.paths./images/upload.post.responses.200") } },
      },
    },
    "/images/list": { get: summary("imageBed", "/images/list.get") },
  };
}

function servicePaths(t: TFunction) {
  const summary = operationSummary(t);
  return {
    "/docker/containers": {
      get: {
        ...summary("docker", "/docker/containers.get"),
        parameters: [
          { name: "id", in: "query", schema: { type: "string" }, description: t("openapiSpec.paths./docker/containers.get.parameters.id") },
          { name: "logs", in: "query", schema: { type: "string" }, description: t("openapiSpec.paths./docker/containers.get.parameters.logs") },
        ],
      },
      post: {
        ...summary("docker", "/docker/containers.post"),
        requestBody: objectBody("application/json", ["id", "action"], {
          id: { type: "string" },
          action: { type: "string", enum: ["start", "stop", "restart", "remove"] },
        }),
      },
    },
    "/monitoring/stats": { get: summary("monitoring", "/monitoring/stats.get") },
    "/users": {
      get: summary("users", "/users.get"),
      post: summary("users", "/users.post"),
    },
    "/users/permissions": { get: summary("users", "/users/permissions.get") },
    "/audit": {
      get: {
        ...summary("audit", "/audit.get"),
        parameters: [
          { name: "page", in: "query", schema: { type: "integer" } },
          { name: "pageSize", in: "query", schema: { type: "integer" } },
        ],
      },
    },
    "/notifications": { get: summary("notifications", "/notifications.get") },
    "/quick-services": { get: summary("quickServices", "/quick-services.get") },
    "/snippets": {
      get: summary("snippets", "/snippets.get"),
      post: summary("snippets", "/snippets.post"),
    },
    "/backups": {
      get: {
        tags: [t("openapiSpec.tags.backups.name")],
        summary: t("openapiSpec.paths./backups.get.summary"),
        description: t("openapiSpec.paths./backups.get.description"),
        parameters: [backupDownloadParameter],
        responses: { "200": { description: t("openapiSpec.paths./backups.get.responses.200"), content: backupGetContent } },
      },
      post: {
        tags: [t("openapiSpec.tags.backups.name")],
        summary: t("openapiSpec.paths./backups.post.summary"),
        ...backupPostContract(t),
      },
    },
    "/dashboard/analytics": {
      get: {
        ...summary("system", "/dashboard/analytics.get"),
        parameters: [{
          name: "type", in: "query",
          schema: { type: "string", enum: ["servers", "downloads", "audit", "image-bed"] },
        }],
      },
    },
    "/system-health": { get: summary("system", "/system-health.get") },
    "/health": {
      get: {
        tags: [t("openapiSpec.tags.system.name")],
        summary: t("openapiSpec.paths./health.get.summary"),
        responses: { "200": { description: "OK" } },
      },
    },
    "/settings": { get: summary("system", "/settings.get") },
    "/status": { get: summary("system", "/status.get") },
  };
}

function buildOpenApiSpec(t: TFunction) {
  return {
    openapi: "3.0.3",
    info: {
      title: t("openapiSpec.info.title"),
      description: t("openapiSpec.info.description"),
      version: "2.0.0",
      contact: { name: t("openapiSpec.info.contact.name") },
    },
    servers: [{ url: "/api", description: t("openapiSpec.info.serverDescription") }],
    tags: [
      { name: t("openapiSpec.tags.auth.name"), description: t("openapiSpec.tags.auth.description") },
      { name: t("openapiSpec.tags.servers.name"), description: t("openapiSpec.tags.servers.description") },
      { name: t("openapiSpec.tags.files.name"), description: t("openapiSpec.tags.files.description") },
      { name: t("openapiSpec.tags.downloads.name"), description: t("openapiSpec.tags.downloads.description") },
      { name: t("openapiSpec.tags.imageBed.name"), description: t("openapiSpec.tags.imageBed.description") },
      { name: t("openapiSpec.tags.docker.name"), description: t("openapiSpec.tags.docker.description") },
      { name: t("openapiSpec.tags.monitoring.name"), description: t("openapiSpec.tags.monitoring.description") },
      { name: t("openapiSpec.tags.users.name"), description: t("openapiSpec.tags.users.description") },
      { name: t("openapiSpec.tags.audit.name"), description: t("openapiSpec.tags.audit.description") },
      { name: t("openapiSpec.tags.notifications.name"), description: t("openapiSpec.tags.notifications.description") },
      { name: t("openapiSpec.tags.quickServices.name"), description: t("openapiSpec.tags.quickServices.description") },
      { name: t("openapiSpec.tags.snippets.name"), description: t("openapiSpec.tags.snippets.description") },
      { name: t("openapiSpec.tags.backups.name"), description: t("openapiSpec.tags.backups.description") },
      { name: t("openapiSpec.tags.ai.name"), description: t("openapiSpec.tags.ai.description") },
      { name: t("openapiSpec.tags.system.name"), description: t("openapiSpec.tags.system.description") },
    ],
    paths: buildCatalogPaths({
      ...accountAndStoragePaths(t),
      ...servicePaths(t),
    }, t),
    components: {
      securitySchemes: {
        cookieAuth: { type: "apiKey", in: "cookie", name: getSessionCookieName() },
        agentTokenAuth: { type: "http", scheme: "bearer", bearerFormat: "VControlHub Agent Token", description: t("openapiSpec.generated.agentAuth") },
        basicAuth: { type: "http", scheme: "basic" },
        webhookSignature: {
          type: "apiKey",
          in: "header",
          name: "X-VControlHub-Signature",
        },
        apiTokenAuth: {
          type: "http",
          scheme: "bearer",
          bearerFormat: "VControlHub API Token",
          description:
            "Create a scoped token under /api-tokens. Bearer access is supported only by operations that explicitly list apiTokenAuth.",
        },
      },
    },
    security: [{ cookieAuth: [] }],
  };
}

export async function GET(request: Request) {
  return withApiRoute(request, { requireAuth: true }, async () => {
    const locale = await getServerLocale();
    const tr = (key: string, vars?: Record<string, string | number>) => t(key, locale, vars);
    return jsonResponse(buildOpenApiSpec(tr));
  });
}
