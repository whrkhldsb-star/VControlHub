"use client";

import { useState } from "react";

import { api } from "@/lib/http/api-client";
import { useApiResource } from "./use-api-resource";

export type DirectoryUser = { id: string; label: string };

type UsersPage = { total?: number; users?: Array<{ id: string; username: string; displayName?: string | null }> };
export const DIRECTORY_PAGE_SIZE = 100;

export function parseUserIds(text: string) {
  return [...new Set(text.split(/[\n,，]+/).map(id => id.trim()).filter(Boolean))];
}

function isAccessRefusal(cause: unknown): boolean {
  const status = typeof cause === "object" && cause !== null && "status" in cause ? Number(cause.status) : null;
  return status === 401 || status === 403;
}

export type UserDirectory = {
  /** Null while the directory loads; empty when it could not be read, and the caller keeps its plain input. */
  users: DirectoryUser[] | null;
  total: number;
  unavailable: boolean;
  /** A failure worth retrying. A viewer without user:read (401/403) is expected to type ids instead. */
  failed: boolean;
  retry: () => void;
};

/** People to pick from instead of pasting raw user ids: on-call rotations, notification recipients. */
export function useUserDirectory(enabled: boolean, search = "", page = 1): UserDirectory {
  const [denied, setDenied] = useState(false);
  const params = new URLSearchParams({ pageSize: String(DIRECTORY_PAGE_SIZE) });
  if (search.trim()) params.set("q", search.trim());
  if (page > 1) params.set("page", String(page));
  const url = "/api/users?" + params;
  const { data, error, reload } = useApiResource({
    key: enabled ? url : null,
    debounceMs: search ? 250 : 0,
    fetcher: (signal) => api.get<UsersPage>(url, { signal }),
    onSuccess: () => setDenied(false),
    onError: (cause) => setDenied(isAccessRefusal(cause)),
  });
  return {
    total: data?.total ?? data?.users?.length ?? 0,
    unavailable: error !== null,
    users: error ? [] : data
      ? (data.users ?? []).map((user) => ({ id: user.id, label: user.displayName ? `${user.displayName} (@${user.username})` : `@${user.username}` }))
      : null,
    failed: error !== null && !denied,
    retry: () => void reload(),
  };
}
