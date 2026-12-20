import { useCallback, useEffect, useState } from "react";
import { isRecord } from "@/lib/type-guards";

type Question = {
  key: string;
  question: string;
  draft: string;
  error: string;
  hadAttachments: boolean;
};

export type UnsentQuestion = {
  question: string;
  error: string;
  draft: string;
  needsAttachments: boolean;
  dismiss: () => void;
  retry: () => void;
};

function readQuestion(key: string): Question | null {
  try {
    const value: unknown = JSON.parse(sessionStorage.getItem(key) ?? "null");
    if (!isRecord(value) || typeof value.question !== "string" || typeof value.error !== "string"
      || typeof value.draft !== "string" || typeof value.hadAttachments !== "boolean") return null;
    return { key, question: value.question, draft: value.draft, error: value.error, hadAttachments: value.hadAttachments };
  } catch {
    return null;
  }
}

function storeQuestion(key: string, question: Question | null) {
  try {
    if (question) sessionStorage.setItem(key, JSON.stringify(question));
    else sessionStorage.removeItem(key);
  } catch {
    // Private browsing and quota limits must not prevent editing or retrying in memory.
  }
}

/** Only failed questions are recoverable. File contents and attachment URLs stay in the live composer. */
export function useUnsentQuestion(
  owner: string | undefined,
  conversationId: string | null,
  setInput: React.Dispatch<React.SetStateAction<string>>,
) {
  const key = owner && conversationId ? `ai-unsent:${owner}:${conversationId}` : null;
  const [stored, setStored] = useState<Question | null>(null);
  const current = stored?.key === key ? stored : null;

  useEffect(() => {
    // eslint-disable-next-line react-hooks/set-state-in-effect -- Session storage is available only after hydration.
    setStored(key ? readQuestion(key) : null);
  }, [key]);

  useEffect(() => {
    // Apply after the conversation switch has cleared the previous composer. A new deep link takes priority.
    if (current) setInput((text) => text || current.draft);
  }, [current, setInput]);

  const remember = useCallback((question: string, error: string, hadAttachments: boolean) => {
    if (!key) return;
    const failed = { key, question, draft: question, error, hadAttachments };
    setStored(failed);
    storeQuestion(key, failed);
  }, [key]);

  const clear = useCallback(() => {
    if (key) storeQuestion(key, null);
    setStored(null);
  }, [key]);

  const edit = (text: string) => {
    setInput(text);
    if (current) storeQuestion(current.key, { ...current, draft: text });
  };

  return { current, remember, clear, edit };
}
