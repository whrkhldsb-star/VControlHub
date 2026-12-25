"use client";

import { useRouter } from "next/navigation";

import { ImageUploadPanel } from "@/components/upload/image-upload-panel";

/** The media page is rendered on the server: a picture that came in shows once the page is asked for again. */
export function MediaImageUploadPanel() {
  const router = useRouter();
  return <ImageUploadPanel onUploaded={() => router.refresh()} />;
}
