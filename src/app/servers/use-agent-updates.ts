"use client";

import { useEffect, useRef, useState } from "react";
import { useRouter } from "next/navigation";
import { useSessionGate } from "@/lib/auth/session-context";
import { api } from "@/lib/http/api-client";
import { getErrorMessage } from "@/lib/http/error-message";
import { useI18n } from "@/lib/i18n/use-locale";
import type { OutdatedAgent } from "@/lib/server/agent/outdated-agents";

const LOOK_AGAIN_MS = 5_000;
/** The hub waits up to two minutes for the Agent's work; stopping, swapping and starting the program take one more. */
const BACK_WITHIN_MS = 4 * 60_000;

export type AgentUpdateRun = {
  total: number;
  /** The server being updated; null once the run is over. */
  current: { name: string; position: number } | null;
  updated: number;
  /** Nothing was changed on these. */
  failed: { name: string; reason: string }[];
  /** Took the new build and has not been heard of since: the run ended here. */
  silent: string | null;
};

/**
 * Updates the connected Agents one after the other and waits for each to report the new build: the servers page is
 * read again until it no longer lists the server. A build that does not connect therefore reaches one server, not all.
 */
export function useAgentUpdates(servers: OutdatedAgent[]) {
  const { t } = useI18n();
  const router = useRouter();
  const { currentTeamId } = useSessionGate();
  const [run, setRun] = useState<AgentUpdateRun | null>(null);
  const listed = useRef(servers);
  useEffect(() => { listed.current = servers; }, [servers]);
  const here = useRef(true);
  useEffect(() => {
    here.current = true;
    return () => { here.current = false; };
  }, []);

  const cameBack = async (id: string) => {
    for (const deadline = Date.now() + BACK_WITHIN_MS; here.current && Date.now() < deadline;) {
      await new Promise((resolve) => window.setTimeout(resolve, LOOK_AGAIN_MS));
      if (!listed.current.some((server) => server.id === id)) return true;
      router.refresh();
    }
    return false;
  };

  const start = async () => {
    const queue = servers.filter((server) => server.online);
    const result: AgentUpdateRun = { total: queue.length, current: null, updated: 0, failed: [], silent: null };
    for (const [index, server] of queue.entries()) {
      setRun({ ...result, current: { name: server.name, position: index + 1 } });
      try {
        await api.post(`/api/servers/${encodeURIComponent(server.id)}/agent`, { operation: "update-native-agent" }, { expectedTeamId: currentTeamId });
      } catch (error) {
        result.failed = [...result.failed, { name: server.name, reason: getErrorMessage(error, t("serversPage.windows.updateFailed")) }];
        continue;
      }
      if (!(await cameBack(server.id))) {
        result.silent = server.name;
        break;
      }
      result.updated += 1;
    }
    setRun({ ...result, current: null });
  };

  return { run, start };
}
