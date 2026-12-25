"use client";

import { useEffect, useRef, useState } from "react";
import { ButtonLink } from "@/components/action-button";
import { Notice } from "@/components/ui-primitives";
import { checkDraftSession, type DraftIdentity, type DraftSessionIssue } from "@/lib/http/api-client";
import { ApiError } from "@/lib/http/api-client-error";
import { useI18n } from "@/lib/i18n/use-locale";

function draftIdentity(): DraftIdentity | null {
  if (typeof document === "undefined") return null;
  const { preferencesUser, preferencesTeam } = document.documentElement.dataset;
  return preferencesUser ? { expectedUserId: preferencesUser, expectedTeamId: preferencesTeam || null } : null;
}

const issueCopy = {
  expired: "login.draft.expired",
  accountChanged: "login.draft.accountChanged",
  customerChanged: "login.draft.customerChanged",
  unverified: "login.draft.unverified",
};

/** Keep the form mounted. Only the person's next submit can send the current field values. */
export function useDraftSession() {
  const { t } = useI18n();
  const [identity] = useState(draftIdentity);
  const [issue, setIssue] = useState<DraftSessionIssue | null>(null);
  const needsCheck = useRef(false);
  const notice = useRef<HTMLDivElement>(null);

  useEffect(() => {
    if (issue) notice.current?.scrollIntoView?.({ block: "center" });
  }, [issue]);

  async function submitDraft<T>(write: (identity?: DraftIdentity) => Promise<T>) {
    if (needsCheck.current) {
      const problem = await checkDraftSession(identity);
      setIssue(problem);
      if (problem) return null;
    }
    try {
      const value = identity ? await write(identity) : await write();
      needsCheck.current = false;
      return { value };
    } catch (error) {
      if (!(error instanceof ApiError) || error.status !== 401) throw error;
      needsCheck.current = true;
      setIssue("expired");
      return null;
    }
  }

  const sessionNotice = issue && (
    <div ref={notice}>
      <Notice tone="danger">
        <p>{t(issueCopy[issue])}</p>
        {(issue === "expired" || issue === "accountChanged") && (
          <ButtonLink href="/login" external className="mt-2">{t("login.draft.signIn")}</ButtonLink>
        )}
        {issue === "customerChanged" && (
          <ButtonLink href="/" external className="mt-2">{t("login.draft.openConsole")}</ButtonLink>
        )}
      </Notice>
    </div>
  );
  return { submitDraft, sessionNotice };
}
