"use client";

import { ActionButton, ButtonLink } from "@/components/action-button";
import { Notice } from "@/components/ui-primitives";
import { copyText } from "@/lib/ui/clipboard";
import Link from "next/link";
import { useEffect, useMemo, useRef, useState, useSyncExternalStore } from "react";

import { useI18n } from "@/lib/i18n/use-locale";
import { UI_INPUT } from "@/lib/ui/classes";
import { getStorageDriverLabel } from "@/lib/i18n/domain-labels";
import { findStorageDriverCapabilities } from "@/lib/storage/client";

type NodeOption = { id: string; name: string; driver: string };

/** What a connection test found; `status` is the HTTP status when the server answered. */
export type WebDavTestResult =
  | { state: "reachable" | "authorized" }
  | { state: "unauthorized" | "forbidden" | "notFound" | "rateLimited" | "notDav" | "unexpected"; status: number }
  | { state: "network" };

/**
 * Ask the endpoint what a WebDAV client would ask first: `OPTIONS`
 * shows that the address answers as WebDAV, and with a token a `PROPFIND` of
 * the root shows whether that token may list the drive. The token goes to this
 * installation only and is not kept.
 */
export async function testWebDavEndpoint(url: string, token: string, request: typeof fetch = fetch, signal?: AbortSignal): Promise<WebDavTestResult> {
  try {
    const options = await request(url, { method: "OPTIONS", credentials: "omit", cache: "no-store", signal });
    signal?.throwIfAborted();
    if (!options.ok) return { state: "unexpected", status: options.status };
    if (!options.headers.get("dav")) return { state: "notDav", status: options.status };
    if (!token) return { state: "reachable" };
    const listing = await request(url, {
      method: "PROPFIND",
      signal,
      credentials: "omit",
      cache: "no-store",
      headers: { Authorization: `Bearer ${token}`, Depth: "0" },
    });
    if (listing.status === 207) return { state: "authorized" };
    if (listing.status === 401) return { state: "unauthorized", status: 401 };
    if (listing.status === 403) return { state: "forbidden", status: 403 };
    if (listing.status === 404) return { state: "notFound", status: 404 };
    if (listing.status === 429) return { state: "rateLimited", status: 429 };
    return { state: "unexpected", status: listing.status };
  } catch {
    return { state: "network" };
  }
}

const subscribeToNothing = () => () => undefined;

export function WebDavSetupPanel({ nodes, origin, originSource = "request", canManageTokens }: {
  nodes: NodeOption[];
  canManageTokens: boolean;
  origin: string;
  /** "configured": the installation's public URL, shown as it is. "request": the server's reading of this request. */
  originSource?: "configured" | "request";
}) {
  const { t } = useI18n();
  const [nodeId, setNodeId] = useState(nodes[0]?.id ?? "");
  const [feedback, setFeedback] = useState("");
  const [token, setToken] = useState("");
  const [testing, setTesting] = useState(false);
  const [result, setResult] = useState<WebDavTestResult | null>(null);
  const activeTest = useRef<AbortController | null>(null);
  useEffect(() => () => activeTest.current?.abort(), []);
  const resetTest = () => {
    activeTest.current?.abort();
    activeTest.current = null;
    setTesting(false);
    setResult(null);
  };
  // Without a configured public URL the address this page was opened at is the one that is known to work:
  // the browser knows its scheme even when the proxy in front did not tell the server.
  const browserOrigin = useSyncExternalStore(subscribeToNothing, () => window.location.origin, () => origin);
  const shownOrigin = originSource === "configured" ? origin : browserOrigin || origin;
  const url = useMemo(() => {
    if (!nodeId) return "";
    return `${shownOrigin}/api/webdav/${encodeURIComponent(nodeId)}/`;
  }, [nodeId, shownOrigin]);

  if (nodes.length === 0) {
    return <Notice tone="info">{t("filesPage.webdav.noNodes")} <ButtonLink href="/files" size="sm">{t("filesPage.subNav.browser")}</ButtonLink></Notice>;
  }

  const insecure = url.startsWith("http://");
  const driver = nodes.find(node => node.id === nodeId)?.driver;
  const agentShare = driver && findStorageDriverCapabilities(driver)?.serverBinding === "file-share";
  const runTest = async () => {
    if (!url || activeTest.current) return;
    const controller = new AbortController();
    activeTest.current = controller;
    setTesting(true);
    setResult(null);
    const answer = await testWebDavEndpoint(url, token.trim(), fetch, controller.signal);
    if (controller.signal.aborted) return;
    activeTest.current = null;
    setResult(answer);
    setTesting(false);
  };
  const succeeded = result?.state === "reachable" || result?.state === "authorized";

  return (
    <div className="space-y-3 text-xs text-[var(--text-secondary)]">
      <p className="leading-relaxed">{t("filesPage.webdav.help")}</p>
      <label className="block">
        <span className="text-xs text-[var(--text-muted)]">{t("filesPage.webdav.selectNode")}</span>
        <select
          className={`${UI_INPUT} mt-1`}
          value={nodeId}
          onChange={(e) => { setNodeId(e.target.value); setFeedback(""); resetTest(); }}
        >
          {nodes.map((n) => (
            <option key={n.id} value={n.id}>
              {n.name} ({getStorageDriverLabel(t, n.driver)})
            </option>
          ))}
        </select>
      </label>
      {agentShare && <p>{t("filesPage.webdav.agentAccess")}</p>}
      <p>{t("filesPage.webdav.stepCopy")}</p>
      <div data-inset className="p-3 font-mono text-xs break-all" data-testid="webdav-url">
        {url || t("filesPage.webdav.pickNode")}
      </div>
      {insecure ? <Notice tone="warning" compact>{t("filesPage.webdav.insecureUrl")}</Notice> : null}
      <ActionButton size="sm" onClick={async () => setFeedback(await copyText(url) ? "filesPage.webdav.copied" : "filesPage.webdav.copyFailed")}>{t("filesPage.webdav.copy")}</ActionButton>
      <span role="status">{feedback && t(feedback)}</span>
      <p>{t("filesPage.webdav.stepConnect")}</p>
      <ul className="list-disc space-y-1 pl-4 text-xs text-[var(--text-muted)]">
        <li>{t("filesPage.webdav.authBearer")}</li>
        <li>{t("filesPage.webdav.authBasic")}</li>
        <li>{t("filesPage.webdav.scopes")}</li>
        <li>{t("filesPage.webdav.methods")}</li>
        <li>{t("filesPage.webdav.deletes")}</li>
      </ul>
      {canManageTokens && (
        <Link href="/api-tokens" className="inline-flex min-h-11 items-center text-[var(--accent)] underline-offset-2 hover:underline">
          {t("filesPage.webdav.manageTokens")}
        </Link>
      )}

      <div data-inset className="space-y-2 p-3">
        <p className="font-medium text-[var(--text-primary)]">{t("filesPage.webdav.test.title")}</p>
        <p className="text-[var(--text-muted)]">{t("filesPage.webdav.test.help")}</p>
        <label className="block">
          <span className="text-xs text-[var(--text-muted)]">{t("filesPage.webdav.test.tokenLabel")}</span>
          <input
            type="password"
            autoComplete="off"
            className={`${UI_INPUT} mt-1`}
            value={token}
            placeholder={t("filesPage.webdav.test.tokenPlaceholder")}
            onChange={(e) => { setToken(e.target.value); resetTest(); }}
          />
        </label>
        <ActionButton size="sm" variant="secondary" loading={testing} disabled={!url || testing} onClick={() => void runTest()}>
          {t("filesPage.webdav.test.run")}
        </ActionButton>
        {result ? (
          <Notice tone={succeeded ? "success" : "danger"} compact>
            <span role="status">{t(`filesPage.webdav.test.result.${result.state}`, { status: "status" in result ? result.status : 0 })}</span>
          </Notice>
        ) : null}
      </div>

      <div className="space-y-1">
        <p className="font-medium text-[var(--text-primary)]">{t("filesPage.webdav.clients.title")}</p>
        <ul className="list-disc space-y-1 pl-4 text-xs text-[var(--text-muted)]">
          <li>{t("filesPage.webdav.clients.verified")}</li>
          <li>{t("filesPage.webdav.clients.noLocks")}</li>
          <li>{t("filesPage.webdav.clients.davfs")}</li>
          <li>{t("filesPage.webdav.clients.windows")}</li>
        </ul>
      </div>
    </div>
  );
}
