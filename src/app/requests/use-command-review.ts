"use client";

import { redirectForSession } from "@/app/account/password/redirect-for-session";
import { startTransition, useState } from "react";
import { useRouter } from "next/navigation";
import { useSessionGate } from "@/lib/auth/session-context";
import { api, ApiError } from "@/lib/http/api-client";
import { getErrorMessage } from "@/lib/http/error-message";
import { useI18n } from "@/lib/i18n/use-locale";

type ReviewState = {
  error?: string;
  success?: string;
  results?: Record<string, string>;
};

export function useCommandReview(mode: "single" | "batch") {
  const { t } = useI18n();
  const router = useRouter();
  const { currentTeamId } = useSessionGate();
  const [state, setState] = useState<ReviewState>({});
  const [isPending, setPending] = useState(false);

  async function submit(data: FormData) {
    setPending(true);
    const selection = mode === "batch"
      ? { commandRequestIds: data.getAll("commandRequestId") }
      : { commandRequestId: data.get("commandRequestId"), acknowledgeCritical: data.get("acknowledgeCritical") === "true" };
    try {
      const result = await api.post<ReviewState>("/api/commands/review", {
        ...selection, decision: data.get("decision") ?? "", comment: data.get("comment") ?? "",
      }, { expectedTeamId: currentTeamId });
      startTransition(() => setState(result));
      if (result.success || result.results) router.refresh();
    } catch (error) {
      if (redirectForSession(error, router)) return;
      const message = error instanceof ApiError && error.status === 403
        ? t("requestsPage.action.accessDenied")
        : getErrorMessage(error, t("requestsPage.action.reviewFailed"));
      startTransition(() => setState({ error: message }));
    } finally {
      setPending(false);
    }
  }

  return { state, submit, isPending };
}
