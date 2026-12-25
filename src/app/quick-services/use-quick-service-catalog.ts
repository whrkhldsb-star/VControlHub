"use client";

import { useCallback, useEffect, useMemo, useRef, useState } from "react";

import { useUrlQueryState } from "@/lib/hooks/use-url-query-state";
import { useApiResource } from "@/lib/hooks/use-api-resource";
import { api } from "@/lib/http/api-client";

import {
  QUICK_SERVICE_PUBLIC_HOST,
  type AppSource,
  type CatalogItem,
  type DockerEnvironmentStatus,
  localizeCatalogItem,
} from "./quick-services-shared";
import { getErrorMessage } from "@/lib/http/error-message";
import { ApiError } from "@/lib/http/api-client-error";
import { useVisibilityInterval } from "@/lib/hooks/use-visibility-interval";

export type QuickServiceServerOption = {
  id: string;
  name: string;
  host: string;
};

type CatalogResponse = {
  servers?: QuickServiceServerOption[];
  hubHostDenied?: boolean;
  catalog?: CatalogItem[];
  remoteCatalog?: CatalogItem[];
  usedPorts?: number[];
  docker?: DockerEnvironmentStatus | null;
  publicHost?: string;
};

type TFn = (key: string, vars?: Record<string, string | number>) => string;

export function useQuickServiceCatalog(t: TFn, canManageHubHost = true, requestedServer = "") {
  const [catalog, setCatalog] = useState<CatalogItem[]>([]);
  const [remoteCatalog, setRemoteCatalog] = useState<CatalogItem[]>([]);
  const [usedPorts, setUsedPorts] = useState<number[]>([]);
  const [dockerStatus, setDockerStatus] = useState<DockerEnvironmentStatus | null>(null);
  const [servers, setServers] = useState<QuickServiceServerOption[]>([]);
  /** empty string = hub-host */
  const { state: target, setField } = useUrlQueryState({ server: "" }, { server: requestedServer });
  const selectedServerId = target.server;
  const setSelectedServerId = useCallback((value: string) => setField("server", value), [setField]);
  const [error, setError] = useState<string | null>(null);
  const [hostName, setHostName] = useState("");
  const [quickServicePublicHost, setQuickServicePublicHost] = useState(QUICK_SERVICE_PUBLIC_HOST);

  const catalogAccess = useRef({ serverId: selectedServerId, denied: false });

  useEffect(() => {
    catalogAccess.current = { serverId: selectedServerId, denied: false };
  }, [selectedServerId]);

  const query = selectedServerId ? `?serverId=${encodeURIComponent(selectedServerId)}` : "";
  const { loading: reading, data, reloadWithResult } = useApiResource({
    key: JSON.stringify([selectedServerId, canManageHubHost]),
    fetcher: (signal) => api.get<CatalogResponse>(`/api/quick-services${query}`, { signal }),
    onSuccess: (data) => {
      const serverAtFetch = selectedServerId;
      if (serverAtFetch && !data.servers?.some((s) => s.id === serverAtFetch)) {
        setServers(data.servers ?? []);
        setError(t("qsPage.invalidTarget"));
        return;
      }
      if (data.hubHostDenied === true) {
        // The hub host is platform infrastructure; this account only gets the
        // nodes it may install on. Move to the first one, or say there is none.
        const options: QuickServiceServerOption[] = Array.isArray(data.servers) ? data.servers : [];
        setServers(options);
        if (options.length > 0) setSelectedServerId(options[0]!.id);
        else setError(t("qsPage.noInstallTargets"));
        return;
      }
      catalogAccess.current.denied = false;
      setError(null);
      setCatalog(data.catalog ?? []);
      setRemoteCatalog(data.remoteCatalog ?? []);
      setUsedPorts(Array.isArray(data.usedPorts) ? data.usedPorts : []);
      setDockerStatus(data.docker ?? null);
      if (Array.isArray(data.servers)) {
        const options = data.servers.map((s) => ({
          id: s.id,
          name: s.name,
          host: s.host,
        }));
        setServers(options);
        // The hub host is platform infrastructure, so a tenant operator must not
        // sit on it by default — the first catalog load would 403 and the page
        // would render an error instead of their own nodes. The initial state is
        // "" because the server list is not known until this response arrives.
        if (!canManageHubHost && !serverAtFetch && options.length > 0) {
          setSelectedServerId(options[0]!.id);
        }
      }
      if (typeof data.publicHost === "string") setQuickServicePublicHost(data.publicHost);
    },
    onError: (err) => {
      if (err instanceof ApiError && (err.status === 401 || err.status === 403)) {
        // An older in-flight success must not restore these rows and restart the interval after a denial.
        catalogAccess.current.denied = true;
        setCatalog([]);
        setRemoteCatalog([]);
        setUsedPorts([]);
        setDockerStatus(null);
      }
      setError(getErrorMessage(err, t("qsPage.loadFailedFallback")));
    },
  });
  const loading = reading && data === null;
  const fetchCatalog = useCallback(async ({ retry = false } = {}) => {
    const access = catalogAccess.current;
    if (access.serverId !== selectedServerId || (access.denied && !retry)) return;
    // The install dialog needs the updated configuration only if it still belongs to this target.
    const fresh = await reloadWithResult().catch(() => undefined);
    if (!fresh || fresh.hubHostDenied || (selectedServerId && !fresh.servers?.some(s => s.id === selectedServerId))) return;
    return (fresh.remoteCatalog ?? []).map((item) => localizeCatalogItem(item, t));
  }, [selectedServerId, reloadWithResult, t]);

  const { data: sources, error: sourcesError, reload: fetchSources } = useApiResource({
    key: canManageHubHost ? selectedServerId : null,
    keepPreviousData: canManageHubHost,
    errorFallback: t("qsPage.sourcesLoadFailed"),
    fetcher: async (signal) => {
      const all: AppSource[] = [];
      let cursor: string | null = null;
      do {
        const url: string = "/api/app-sources?includeApps=false" + (cursor ? "&cursor=" + encodeURIComponent(cursor) : "");
        const data = await api.get<{ sources: AppSource[]; nextCursor?: string }>(url, { signal });
        all.push(...(data.sources ?? []));
        cursor = data.nextCursor ?? null;
      } while (cursor && !signal.aborted);
      return all;
    },
  });

  useEffect(() => {
    // eslint-disable-next-line react-hooks/set-state-in-effect -- the host is only known in the browser
    setHostName(window.location.hostname);
  }, []);
  const hasInstallingService = [...catalog, ...remoteCatalog].some(
    (service) => service.status === "installing",
  );
  // A read that takes longer than the interval goes on: asked again, it would start over each time and never land.
  useVisibilityInterval(() => {
    if (!reading) void fetchCatalog();
  }, hasInstallingService ? 3000 : null);

  // Local templates ship English text; show them in the viewer's language.
  const localizedCatalog = useMemo(() => catalog.map((item) => localizeCatalogItem(item, t)), [catalog, t]);
  const localizedRemoteCatalog = useMemo(() => remoteCatalog.map((item) => localizeCatalogItem(item, t)), [remoteCatalog, t]);

  return {
    catalog: localizedCatalog,
    remoteCatalog: localizedRemoteCatalog,
    sources: sources ?? [],
    usedPorts,
    dockerStatus,
    servers,
    selectedServerId,
    setSelectedServerId,
    loading,
    error,
    sourcesError,
    hostName,
    quickServicePublicHost,
    fetchCatalog,
    fetchSources,
  };
}
