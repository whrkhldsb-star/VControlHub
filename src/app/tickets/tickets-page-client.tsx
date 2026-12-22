"use client";

import { useCallback, useEffect, useRef, useState, type ComponentProps, type ReactNode } from "react";
import { useRouter } from "next/navigation";

import { ActionButton, ButtonLink } from "@/components/action-button";
import { CustomerSwitcher } from "@/components/customer-switcher";
import { Plus } from "@/components/icons";
import { PageHeader, SurfacePanel } from "@/components/page-shell";
import { useI18n } from "@/lib/i18n/use-locale";
import { useUrlQueryState } from "@/lib/hooks/use-url-query-state";

import { CreateTicketForm } from "./create-ticket-form";
import { TicketWorkspace } from "./ticket-workspace";

type Props = {
  header: { eyebrow?: string; title: string; description?: string };
  canCreate: boolean;
  canManage?: boolean;
  canReadCommands?: boolean;
  servers: { id: string; name: string; host: string }[];
  /** The figures under the header, rendered by the server. */
  stats: ReactNode;
  workspace: Omit<ComponentProps<typeof TicketWorkspace>, "onCreate">;
};

/**
 * The tickets page around its figures. "New ticket" sits in the header and opens the form right under it; the list
 * comes first otherwise, as on the other pages that create things. An empty list offers the same command.
 */
export function TicketsPageClient({ header, canCreate, canManage = false, canReadCommands = false, servers, stats, workspace }: Props) {
  const { t } = useI18n();
  const router = useRouter();
  // A scope change remounts the page. Keep only the request to open the form in the URL.
  const { state, setField } = useUrlQueryState({ create: "" });
  const creating = canCreate && state.create === "1";
  const panelRef = useRef<HTMLDivElement>(null);
  const close = useCallback(() => setField("create", ""), [setField]);
  const open = canCreate && !creating ? () => setField("create", "1") : undefined;

  // A filed ticket closes the form, which changes the address, and then renders the page again for that address: this
  // effect comes after the one in `useUrlQueryState` that writes it.
  const [filed, setFiled] = useState(0);
  const onCreated = useCallback(() => { setFiled((count) => count + 1); close(); }, [close]);
  useEffect(() => {
    if (filed > 0) router.refresh();
  }, [filed, router]);

  // Opened from the empty list further down too: bring the form into view.
  useEffect(() => {
    if (creating) panelRef.current?.scrollIntoView?.({ behavior: "smooth", block: "start" });
  }, [creating]);

  return (
    <>
      <PageHeader eyebrow={header.eyebrow} title={header.title} description={header.description} className="mb-6">
        {canReadCommands ? (
          <ButtonLink href="/requests" size="sm" variant="ghost">
            {t("ticketsPage.link.approvals")}
          </ButtonLink>
        ) : null}
        {canManage ? (
          <ButtonLink href="/itsm" size="sm" variant="secondary">
            {t("ticketsPage.link.integrations")}
          </ButtonLink>
        ) : null}
        {open ? (
          <ActionButton icon={<Plus size={16} aria-hidden />} onClick={open}>
            {t("ticketsPage.form.title")}
          </ActionButton>
        ) : null}
      </PageHeader>
      {creating ? (
        <div ref={panelRef} className="mb-6 scroll-mt-24">
          <SurfacePanel title={t("ticketsPage.form.title")}>
            {workspace.allCustomers ? (
              <div className="max-w-md space-y-3">
                <p className="text-sm text-[var(--text-secondary)]">{t("ticketsPage.form.chooseCustomer")}</p>
                <CustomerSwitcher />
                <ActionButton variant="secondary" onClick={close}>{t("common.cancel")}</ActionButton>
              </div>
            ) : <CreateTicketForm servers={servers} onCreated={onCreated} onClose={close} />}
          </SurfacePanel>
        </div>
      ) : null}
      {stats}
      <TicketWorkspace {...workspace} onCreate={open} />
    </>
  );
}
