/**
 * Dynamic wrapper around `ImagePreviewModal`.
 *
 * The full-size preview only renders when the user clicks an
 * image card. Routing it through `next/dynamic` defers the modal
 * chunk (full Image component, copy / delete action handlers) until
 * that interaction. The stub matches the modal's bounded dimensions
 * so the user doesn't see a layout shift on the first
 * open while the chunk loads.
 *
 * `ssr: false` is correct: the modal is purely an interaction
 * affordance, and pre-rendering it would have no value. Stub
 * preserves vertical space so a slow chunk doesn't make the page
 * look broken.
 *
 * Prop types via `ComponentProps<typeof import(...)>` — TS-only
 * construct that webpack does not follow, so the real component is
 * NOT pulled back into the parent chunk.
 */
"use client";

import dynamic from "next/dynamic";
import type { ComponentProps, ComponentType } from "react";
import { createPortal } from "react-dom";
import { dialogOverlayClass, dialogPanelClass } from "@/components/modal-shell";

type ImagePreviewModalProps = ComponentProps<
  typeof import("./image-preview-modal").ImagePreviewModal
>;

function ImagePreviewModalStub() {
  if (typeof document === "undefined") return null;
  return createPortal(
    <div
      aria-hidden
      data-modal-overlay
      className={dialogOverlayClass("center", "strong")}
    >
      <div className={`${dialogPanelClass({ size: "full" })} h-[min(44rem,calc(100dvh-2rem))] animate-pulse`} />
    </div>,
    document.body,
  );
}

export const ImagePreviewModalLazy: ComponentType<ImagePreviewModalProps> =
  dynamic(
    () =>
      import("./image-preview-modal").then((m) => m.ImagePreviewModal),
    { ssr: false, loading: () => <ImagePreviewModalStub /> },
  );

export type { ImagePreviewModalProps };
