import type { NormalizedApp } from "./adapters";
import { normalizedAppToTemplate } from "./app-source-sync";
import { SERVICE_CATALOG } from "./catalog";
import type { listQuickServices } from "./service";
import { templateFromStoredService } from "./service-lifecycle";
import { templateRevision } from "./template-revision";
import type { ServiceTemplate } from "./types";

type InstalledService = Omit<Awaited<ReturnType<typeof listQuickServices>>[number], "envJson"> & { envKeyCount?: number };

function installedTemplate(service: InstalledService) {
  // Start and update recreate the stored configuration even if the upstream source has changed.
  // Do not parse or expose generated credentials in either catalog.
  try {
    return templateFromStoredService({ ...service, envJson: "{}" });
  } catch {
    // Damaged JSON on one installation must not hide the controls for all the others.
    return templateFromStoredService({ ...service, envJson: "{}", volumesJson: "[]", extraPortsJson: null });
  }
}

/** Explicit projections keep template secrets and source payloads out of both catalog views. */
export function serviceCatalogView(installed: InstalledService[], remoteApps: NormalizedApp[], view: "sources" | "install") {
  const bySlug = new Map(installed.map(service => [service.slug, service]));
  const stored = new Map<string, ServiceTemplate>();
  if (view === "install") {
    for (const service of installed) stored.set(service.slug, installedTemplate(service));
  }
  function entry(catalogTemplate: ServiceTemplate) {
    const current = bySlug.get(catalogTemplate.slug);
    const template = stored.get(catalogTemplate.slug) ?? catalogTemplate;
    return {
      slug: template.slug,
      name: template.name,
      category: template.category,
      icon: template.icon,
      description: template.description,
      image: template.image,
      defaultPort: template.defaultPort,
      internalPort: template.internalPort ?? null,
      path: template.path,
      status: current ? current.status : "available",
      id: current?.id ?? null,
      containerId: current?.containerId ?? null,
      port: current?.port ?? null,
      error: current?.error ?? null,
      ...(view === "install" && {
        envKeyCount: current?.envKeyCount ?? Object.keys(template.envJson ?? {}).length,
        volumesJson: template.volumesJson,
        extraPorts: template.extraPorts ?? [],
      }),
    };
  }
  const listed = new Set([...SERVICE_CATALOG, ...remoteApps].map(app => app.slug));
  const unlisted = [...stored.values()].filter(template => !listed.has(template.slug));
  return {
    localCatalog: [...SERVICE_CATALOG, ...unlisted].map(template => ({ ...entry(template), source: "local" })),
    remoteCatalog: remoteApps.map(app => ({
      ...entry(app),
      ...(view === "install" && { revision: templateRevision(normalizedAppToTemplate(app)) }),
      source: app.sourceName,
      stars: app.stars,
      monthlyPulls: app.monthlyPulls,
    })),
  };
}
