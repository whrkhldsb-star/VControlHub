import { gatewayMetricsAuthorization, gatewayMetricsUrl } from "@/lib/monitoring/gateway-metrics";
import { apiCopy } from "@/lib/i18n/api-copy";

import { assertPlatformAdmin } from "@/lib/auth/platform-admin-guard";
import { withApiRoute } from "@/lib/auth/api-guard";
import { createLogger } from "@/lib/logging";
import { config } from "@/lib/config/env";
import {
	getObservabilitySnapshot,
	setWsActive,
} from "@/lib/logging/runtime-metrics";
import { getErrorMessage } from "@/lib/http/error-message";
import { jsonResponse } from "@/lib/http/json-response";

export const dynamic = "force-dynamic";

const logger = createLogger("api:observability");

type SshMetricsPayload = {
	websocket?: {
		active: number;
		opened: number;
		closed: number;
		errors: number;
		rejected: number;
	};
	activeClients?: number;
};

async function mergeSshWsMetrics(snapshot: ReturnType<typeof getObservabilitySnapshot>) {
	try {
		const host = config.ssh.wsHost;
		const secret = config.ssh.wsSecret;
		if (!secret) return snapshot;
		const res = await fetch(gatewayMetricsUrl(host, config.ssh.wsPort), {
			headers: { authorization: gatewayMetricsAuthorization(secret) },
			redirect: "error",
			signal: AbortSignal.timeout(1500),
			cache: "no-store",
		});
		if (!res.ok) return snapshot;
		const payload = (await res.json()) as SshMetricsPayload;
		if (payload.websocket) {
			snapshot.websocket.ssh = { ...payload.websocket };
		} else if (typeof payload.activeClients === "number") {
			setWsActive("ssh", payload.activeClients);
			snapshot.websocket.ssh.active = payload.activeClients;
		}
	} catch (error) {
		logger.debug("ssh-ws metrics scrape skipped", {
			error: getErrorMessage(error, String(error)),
		});
	}
	return snapshot;
}

/**
 * Combined runtime observability snapshot:
 * Web Vitals aggregates, notification delivery latency/failure rates,
 * and WebSocket connection counters (notification in-process + SSH-WS scrape).
 */
export async function GET(request: Request) {
	return withApiRoute(
		request,
		{ permission: "audit:read", errorMessage: apiCopy("apiCopy.failed.to.fetch.observability.metrics.b9fb0882") },
		async ({ session }) => {
			// The whole platform's runtime (every user's web vitals, delivery
			// and connection counters), like /api/monitoring/stats: the platform
			// role's, whatever audit:read a customer identity template grants.
			assertPlatformAdmin(session);
			const metrics = await mergeSshWsMetrics(getObservabilitySnapshot());
			return jsonResponse({ metrics });
		},
	);
}
