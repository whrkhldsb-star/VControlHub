"use client";

import { useState } from "react";

import { api } from "@/lib/http/api-client";
import { useApiResource } from "./use-api-resource";

export type DirectoryUser = { id: string; label: string };

type UsersPage = { users?: Array<{ id: string; username: string; displayName?: string | null }> };

function isAccessRefusal(cause: unknown): boolean {
  const status = typeof cause === "object" && cause !== null && "status" in cause ? Number(cause.status) : null;
  return status === 401 || status === 403;
}

export type UserDirectory = {
  /** Null while the directory loads; empty when it could not be read, and the caller keeps its plain input. */
  users: DirectoryUser[] | null;
  /** A failure worth retrying. A viewer without user:read (401/403) is expected to type ids instead. */
  failed: boolean;
  retry: () => void;
};

/** People to pick from instead of pasting raw user ids: on-call rotations, notification recipients. */
export function useUserDirectory(enabled: boolean): UserDirectory {
  const [denied, setDenied] = useState(false);
  const { data, error, reload } = useApiResource({
    key: enabled ? "users" : null,
    fetcher: (signal) => api.get<UsersPage>("/api/users?pageSize=100", { signal }),
    onSuccess: () => setDenied(false),
    onError: (cause) => setDenied(isAccessRefusal(cause)),
  });
  return {
    users: data
      ? (data.users ?? []).map((user) => ({ id: user.id, label: user.displayName ? `${user.displayName} (@${user.username})` : `@${user.username}` }))
      : error ? [] : null,
    failed: error !== null && !denied,
    retry: () => void reload(),
  };
}
