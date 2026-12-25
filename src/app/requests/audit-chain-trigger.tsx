"use client";

import { useState } from "react";
import { ActionButton } from "@/components/action-button";
import { AuditChainDrawer } from "@/components/audit-chain-drawer";
import { useI18n } from "@/lib/i18n/use-locale";

export function AuditChainTrigger({ commandRequestId }: { commandRequestId: string }) {
  const { t } = useI18n();
  const [open, setOpen] = useState(false);

  return (
    <div>
      <ActionButton size="sm" variant="secondary" onClick={() => setOpen(true)}>
        {t("audit.chain.openButton")}
      </ActionButton>
      <AuditChainDrawer
        commandRequestId={open ? commandRequestId : null}
        open={open}
        onClose={() => setOpen(false)}
      />
    </div>
  );
}
