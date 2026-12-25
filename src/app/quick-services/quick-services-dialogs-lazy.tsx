/**
 * Dynamic wrappers around the Quick Services confirmation dialogs.
 *
 * The install / uninstall / source-delete confirmations render
 * as a fixed-overlay modal only when the user clicks the corresponding
 * action. They are NOT part of the initial /quick-services render path,
 * so deferring their chunks (and the small amount of dialog code +
 * icon classes) is a free bundle win.
 *
 * `ssr: false` is correct: the dialogs read no SSR-visible state and
 * can never be invoked before the user is on the page.
 *
 * Prop types are read via `ComponentProps<typeof import(...)>` — a
 * TypeScript-only construct that webpack does not follow, so the
 * real components are NOT pulled back into the parent chunk.
 */
"use client";

import dynamic from "next/dynamic";
import type { ComponentProps, ComponentType } from "react";
import { createPortal } from "react-dom";

import { dialogOverlayClass, dialogPanelClass } from "@/components/modal-shell";

/* ── Stubs ──────────────────────────────────────────────────────── */

function DialogStub({ label }: { label: string }) {
  if (typeof document === "undefined") return null;
  return createPortal(
    <div
      aria-hidden
      data-modal-overlay
      data-testid={`quick-service-${label}-loading`}
      className={dialogOverlayClass()}
    >
      <div className={`${dialogPanelClass()} h-48 animate-pulse`} />
    </div>,
    document.body,
  );
}

/* ── Uninstall confirmation ─────────────────────────────────────── */

type PendingUninstallDialogProps = ComponentProps<
  typeof import("./pending-uninstall-dialog").PendingUninstallDialog
>;
export const PendingUninstallDialogLazy: ComponentType<PendingUninstallDialogProps> =
  dynamic(
    () =>
      import("./pending-uninstall-dialog").then(
        (m) => m.PendingUninstallDialog,
      ),
    {
      ssr: false,
      loading: () => <DialogStub label="uninstall" />,
    },
  );
export type { PendingUninstallDialogProps };

/* ── Install / update config preview confirmation ─── */

type ConfigPreviewDialogProps = ComponentProps<
  typeof import("./config-preview-dialog").ConfigPreviewDialog
>;
export const ConfigPreviewDialogLazy: ComponentType<ConfigPreviewDialogProps> =
  dynamic(
    () =>
      import("./config-preview-dialog").then(
        (m) => m.ConfigPreviewDialog,
      ),
    {
      ssr: false,
      loading: () => <DialogStub label="config-preview" />,
    },
  );
export type { ConfigPreviewDialogProps };
