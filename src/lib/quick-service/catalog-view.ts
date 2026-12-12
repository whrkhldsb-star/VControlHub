import type { NormalizedApp } from "./adapters";
import { normalizedAppToTemplate } from "./app-source-sync";
import { SERVICE_CATALOG } from "./catalog";
import type { listQuickServices } from "./service";
import { templateRevision } from "./template-revision";
import type { ServiceTemplate } from "./types";

type InstalledService = Pick<Awaited<ReturnType<typeof listQuickServices>>[number],
	"slug" | "id" | "status" | "containerId" | "port" | "error">;

/** Explicit projections keep template secrets and source payloads out of both catalog views. */
export function serviceCatalogView(installed: InstalledService[], remoteApps: NormalizedApp[], view: "sources" | "install") {
	const bySlug = new Map(installed.map(service => [service.slug, service]));
	function entry(template: ServiceTemplate) {
		const current = bySlug.get(template.slug);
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
				envKeyCount: Object.keys(template.envJson ?? {}).length,
				volumesJson: template.volumesJson,
				extraPorts: template.extraPorts ?? [],
			}),
		};
	}
	return {
		localCatalog: SERVICE_CATALOG.map(template => ({ ...entry(template), source: "local" })),
		remoteCatalog: remoteApps.map(app => ({
			...entry(app),
			...(view === "install" && { revision: templateRevision(normalizedAppToTemplate(app)) }),
			source: app.sourceName,
			stars: app.stars,
			monthlyPulls: app.monthlyPulls,
		})),
	};
}
