import { readResponseTextLimited } from "@/lib/http/response-body";
import { sendChatRequestToProvider } from "@/lib/ai/service-runtime";
import type { AiOpsExecutedAction, AiOpsFinding, AiOpsMode, AiOpsRecommendedAction } from "./types";
import type { loadBoundAiOpsProvider } from "./provider-binding";
import type { SystemHealthSignal } from "./scan-signals";

const AI_OPS_ANALYSIS_MAX_TOKENS = 3000;

/**
 * Every rule `collectSystemHealthSignals` runs; `signals` carries only the
 * ones that tripped. Without this list a healthy scan sent `signals: []`
 * alone, and the model read the silence as a broken collector.
 */
const AI_OPS_CHECKS = [
  "Enabled alert rules: more than 20",
  "Command executions: more than 5 failures in the last 24 hours",
  "Playbook runs: any failure in the last 24 hours",
  "Servers: any reported offline in the last 30 minutes",
  "Backups: any failure in the last 24 hours",
  "Job queue: more than 100 completed jobs beyond their type's retention",
  "Server resources in the last 30 minutes: CPU above 85%, memory above 90%, disk above 85%",
] as const;

export async function requestProviderAnalysis(
  provider: NonNullable<Awaited<ReturnType<typeof loadBoundAiOpsProvider>>>,
  signals: SystemHealthSignal[],
  signal: AbortSignal,
  locale: string,
): Promise<string> {
  const { response, providerType } = await sendChatRequestToProvider(
    {
      providerId: provider.id,
      model: provider.defaultModel,
      stream: false,
      temperature: 0.1,
      // Reasoning models spend completion tokens thinking before they answer:
      // at 700 GLM-5.3 returned a cut-off sentence and GLM-5.3-flash nothing.
      // 3000 leaves room for both and still finishes inside the 90 s
      // non-streaming provider timeout at ~45 tokens/s.
      max_tokens: AI_OPS_ANALYSIS_MAX_TOKENS,
      messages: [
        {
          role: "system",
          content: [
            "You are an infrastructure operations reviewer. Analyze only the supplied health facts. Prioritize impact, explain likely relationships, and suggest verification steps. Do not invent measurements, credentials, hosts, or commands. Keep the response concise.",
            "`checks` lists every check that ran; `signals` holds only the checks that found a problem. A check whose data could not be read appears as a `scan.incomplete` signal naming it: say that check's result is unknown. An empty `signals` list means every check ran and passed: say so in one or two sentences.",
            `Write the answer in ${locale === "en" ? "English" : "Simplified Chinese"}.`,
          ].join("\n"),
        },
        {
          role: "user",
          content: JSON.stringify({ collectedAt: new Date().toISOString(), checks: AI_OPS_CHECKS, signals: signals.map(({ id, severity, title, body, source }) => ({ id, severity, title, body, source })) }),
        },
      ],
    },
    provider,
    signal,
  );
  const payload = JSON.parse(await readResponseTextLimited(response, 256 * 1024)) as
    | {
        choices?: Array<{ finish_reason?: unknown; message?: { content?: unknown } }>;
        content?: Array<{ type?: string; text?: unknown }>;
      }
    | null;
  const openAiText = payload?.choices?.[0]?.message?.content;
  const anthropicText = payload?.content
    ?.filter((part) => part.type === "text" && typeof part.text === "string")
    .map((part) => part.text as string)
    .join("\n");
  const text =
    (typeof openAiText === "string" ? openAiText : anthropicText)?.trim() ?? "";
  const truncated = payload?.choices?.[0]?.finish_reason === "length";
  if (!text) {
    throw new Error(
      truncated
        ? `AI Ops provider (${providerType}) used the whole ${AI_OPS_ANALYSIS_MAX_TOKENS}-token budget before answering`
        : `AI Ops provider (${providerType}) returned no analysis text`,
    );
  }
  return `${text.replace(/\0/g, "").slice(0, 4000)}${truncated ? "\n\n[…]" : ""}`;
}

export function buildExplainableReport(
  mode: AiOpsMode,
  signals: SystemHealthSignal[],
  actions: Array<AiOpsRecommendedAction | AiOpsExecutedAction>,
): string {
  const severityCounts = { info: 0, warning: 0, critical: 0 };
  for (const signal of signals) severityCounts[signal.severity] += 1;
  const executed = actions.filter(
    (action) => "executed" in action && action.executed,
  ).length;
  const failed = actions.filter(
    (action) => "executed" in action && !action.executed,
  ).length;
  return [
    `mode=${mode}`,
    `findings=${signals.length} (critical=${severityCounts.critical}, warning=${severityCounts.warning}, info=${severityCounts.info})`,
    `actions=${actions.length} (executed=${executed}, not_executed=${failed})`,
    ...signals
      .slice(0, 10)
      .map(
        (signal) =>
          `[${signal.severity}] ${signal.title}: ${signal.body} (source=${signal.source})`,
      ),
  ].join("\n");
}

export function buildScan(
  mode: AiOpsMode,
  signals: SystemHealthSignal[],
): {
  findings: AiOpsFinding[];
  actions: AiOpsRecommendedAction[] | AiOpsExecutedAction[];
  status: "ok" | "warning";
} {
  const findings: AiOpsFinding[] = signals.map((s) => ({
    id: s.id,
    severity: s.severity,
    title: s.title,
    body: s.body,
    source: s.source,
    ...(s.count !== undefined && { count: s.count }),
    ...(s.samples && { samples: s.samples }),
  }));

  if (mode === "autonomous") {
    const actions = signals.reduce<AiOpsExecutedAction[]>((out, s) => {
      const action =
        s.id === "job.stale-accumulation"
          ? "cache.purge:stale"
          : s.severity === "warning"
            ? "alert.evaluate"
            : null;
      if (action) {
        out.push({
          id: `${s.id}.autonomous`,
          ...(s.cleanup && { cleanup: s.cleanup }),
          action,
          risk: "low",
          executed: false,
          result: `Pending safe executor processing; source=${s.source}`,
        });
      }
      return out;
    }, []);
    return {
      findings,
      actions,
      status: signals.length > 0 ? "warning" : "ok",
    };
  }

  const actions: AiOpsRecommendedAction[] = signals.map((s) => {
    // Map signal source to an actionable recommendation.
    // Critical signals → alert.evaluate with high risk + requires approval
    // Info signals about stale jobs → cache.purge:stale (safe, no approval)
    // Warning signals → alert.evaluate with low risk (safe, no approval)
    const isStaleJobSignal = s.id === "job.stale-accumulation";
    const action = isStaleJobSignal ? "cache.purge:stale" : "alert.evaluate";
    const risk =
      s.severity === "critical" ? ("high" as const) : ("low" as const);
    return {
      id: `${s.id}.reco`,
      ...(s.cleanup && { cleanup: s.cleanup }),
      action,
      risk,
      requiresApproval: s.severity === "critical",
      reason: s.body,
    };
  });
  return {
    findings,
    actions,
    status: signals.length > 0 ? "warning" : "ok",
  };
}
