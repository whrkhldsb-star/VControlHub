"use client";

import { useCallback, useEffect, useMemo, useRef, useState } from "react";

import { useUrlQueryState } from "@/lib/hooks/use-url-query-state";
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
  const [sources, setSources] = useState<AppSource[]>([]);
  const [usedPorts, setUsedPorts] = useState<number[]>([]);
  const [dockerStatus, setDockerStatus] = useState<DockerEnvironmentStatus | null>(null);
  const [servers, setServers] = useState<QuickServiceServerOption[]>([]);
  /** empty string = hub-host */
  const { state: target, setField } = useUrlQueryState({ server: "" }, { server: requestedServer });
  const selectedServerId = target.server;
  const setSelectedServerId = useCallback((value: string) => setField("server", value), [setField]);
  const [loading, setLoading] = useState(true);
  const [error, setError] = useState<string | null>(null);
  const [sourcesError, setSourcesError] = useState<string | null>(null);
  const [hostName, setHostName] = useState("");
  const [quickServicePublicHost, setQuickServicePublicHost] = useState(QUICK_SERVICE_PUBLIC_HOST);

  const catalogAccess = useRef({ serverId: selectedServerId, denied: false });

  useEffect(() => {
    catalogAccess.current = { serverId: selectedServerId, denied: false };
  }, [selectedServerId]);

  const fetchCatalog = useCallback(async ({ retry = false } = {}) => {
    const serverAtFetch = selectedServerId;
    const access = catalogAccess.current;
    if (access.serverId !== serverAtFetch || (access.denied && !retry)) return;
    try {
      const qs = serverAtFetch
        ? `?serverId=${encodeURIComponent(serverAtFetch)}`
        : "";
      const data = await api.get<CatalogResponse>(`/api/quick-services${qs}`);
      if (catalogAccess.current !== access) return;
      setLoading(false);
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
      access.denied = false;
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
      return (data.remoteCatalog ?? []).map((item) => localizeCatalogItem(item, t));
    } catch (err) {
      if (catalogAccess.current !== access) return;
      setLoading(false);
      if (err instanceof ApiError && (err.status === 401 || err.status === 403)) {
        // An older in-flight success must not restore these rows and restart the interval after a denial.
        catalogAccess.current = { serverId: serverAtFetch, denied: true };
        setCatalog([]);
        setRemoteCatalog([]);
        setUsedPorts([]);
        setDockerStatus(null);
      }
      setError(getErrorMessage(err, t("qsPage.loadFailedFallback")));
    }
  }, [selectedServerId, t, canManageHubHost, setSelectedServerId]);

  const fetchSources = useCallback(async () => {
    // App sources are platform-level catalog feeds (user:manage); a customer
    // account would only collect a refusal here.
    if (!canManageHubHost) return;
    try {
      const all: AppSource[] = [];
      let cursor: string | null = null;
      do {
        const url: string = "/api/app-sources?includeApps=false" + (cursor ? "&cursor=" + encodeURIComponent(cursor) : "");
        const data = await api.get<{ sources: AppSource[]; nextCursor?: string }>(url);
        all.push(...(data.sources ?? []));
        cursor = data.nextCursor ?? null;
      } while (cursor);
      setSources(all);
      setSourcesError(null);
    } catch (err) {
      setSourcesError(getErrorMessage(err, t("qsPage.sourcesLoadFailed")));
    }
  }, [t, canManageHubHost]);

  /* eslint-disable react-hooks/set-state-in-effect -- catalog bootstrap + hostName browser capability read. */
  useEffect(() => {
    if (!catalogAccess.current.denied) {
      setLoading(true);
      void fetchCatalog();
    }
    void fetchSources();
  }, [fetchCatalog, fetchSources]);

  useEffect(() => {
    if (typeof window !== "undefined") {
      setHostName(window.location.hostname);
    }
  }, []);
  /* eslint-enable react-hooks/set-state-in-effect */
  const hasInstallingService = [...catalog, ...remoteCatalog].some(
    (service) => service.status === "installing",
  );
  useVisibilityInterval(() => {
    void fetchCatalog();
  }, hasInstallingService ? 3000 : null);

  // Local templates ship English text; show them in the viewer's language.
  const localizedCatalog = useMemo(() => catalog.map((item) => localizeCatalogItem(item, t)), [catalog, t]);
  const localizedRemoteCatalog = useMemo(() => remoteCatalog.map((item) => localizeCatalogItem(item, t)), [remoteCatalog, t]);

  return {
    catalog: localizedCatalog,
    remoteCatalog: localizedRemoteCatalog,
    sources,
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
