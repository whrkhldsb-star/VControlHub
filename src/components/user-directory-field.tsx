"use client";

import { useState } from "react";

import { DIRECTORY_PAGE_SIZE, parseUserIds, useUserDirectory } from "@/lib/hooks/use-user-directory";
import { useI18n } from "@/lib/i18n/use-locale";
import { UI_INPUT } from "@/lib/ui/classes";
import { Pagination } from "./pagination";
import { CheckboxField, Notice } from "./ui-primitives";

type Props = {
  id: string;
  value: string;
  onChange: (value: string) => void;
  placeholder: string;
  label: string;
  maxSelected?: number;
};

/** Keep the caller's raw IDs editable when this account cannot read the directory. */
export function UserDirectoryField({ id, value, onChange, placeholder, label, maxSelected }: Props) {
  const { t } = useI18n();
  const [search, setSearch] = useState("");
  const [page, setPage] = useState(1);
  const { users, total, unavailable, failed, retry } = useUserDirectory(true, search, page);
  const [labels, setLabels] = useState(new Map<string, string>());
  const selected = maxSelected ? parseUserIds(value) : value ? [value] : [];
  const visible = new Map(users?.map(user => [user.id, user.label]));
  const retained = selected.filter(key => !visible.has(key));

  function navigate(query: string, target: number) {
    // Only selected names need to survive leaving this page.
    setLabels(new Map(selected.map(key => [key, visible.get(key) ?? labels.get(key) ?? key])));
    setSearch(query);
    setPage(target);
  }

  if (unavailable || (!search && page === 1 && users?.length === 0)) {
    return (
      <>
        {maxSelected ? (
          <textarea id={id} value={value} aria-label={label} onChange={event => onChange(event.target.value)} placeholder={placeholder} rows={2} className={UI_INPUT} />
        ) : (
          <input id={id} value={value} aria-label={label} onChange={event => onChange(event.target.value)} className={UI_INPUT} />
        )}
        {failed && (
          <Notice tone="warning" compact action={{ label: t("common.retry"), onClick: retry }}>
            {t("common.directory.failed")}
          </Notice>
        )}
      </>
    );
  }

  const choices = [...retained.map(key => ({ id: key, label: labels.get(key) ?? key })), ...users ?? []];
  return (
    <div className="space-y-2">
      <input
        id={maxSelected ? id : undefined}
        type="search"
        maxLength={100}
        aria-label={t("common.directory.search")}
        placeholder={t("common.directory.search")}
        value={search}
        className={UI_INPUT}
        onChange={event => {
          event.stopPropagation();
          navigate(event.target.value, 1);
        }}
        onKeyDown={event => { if (event.key === "Enter") event.preventDefault(); }}
      />
      {maxSelected ? (
        <div role="group" aria-label={label} className="max-h-48 space-y-1 overflow-y-auto">
          {choices.map(user => {
            const checked = selected.includes(user.id);
            return (
              <CheckboxField
                key={user.id}
                label={user.label}
                checked={checked}
                disabled={!checked && selected.length >= maxSelected}
                onChange={() => onChange((checked ? selected.filter(key => key !== user.id) : [...selected, user.id]).join("\n"))}
              />
            );
          })}
        </div>
      ) : (
        <select id={id} value={value} aria-label={label} onChange={event => onChange(event.target.value)} className={UI_INPUT}>
          <option value="">{placeholder}</option>
          {choices.map(user => <option key={user.id} value={user.id}>{user.label}</option>)}
        </select>
      )}
      {!users?.length && (
        <p role="status" className="text-xs text-[var(--text-muted)]">{t(users ? "common.directory.empty" : "common.loading")}</p>
      )}
      {users && <Pagination page={page} pageSize={DIRECTORY_PAGE_SIZE} totalItems={total} onPageChange={target => navigate(search, target)} />}
    </div>
  );
}
