"use client";

import { useState, type AnchorHTMLAttributes, type MouseEvent, type ReactNode } from "react";

type DataAttributes = { [key: `data-${string}`]: string | boolean | undefined };

/**
 * A HEAD check lets a stale page show an expired unlock or a spent download
 * allowance before the browser starts saving an attachment.
 */
export function ShareDownloadLink({ href, token, guarded, children, ...rest }: {
  href: string;
  token: string;
  /** The share has a password or a download limit. */
  guarded: boolean;
  children: ReactNode;
} & Omit<AnchorHTMLAttributes<HTMLAnchorElement>, "href" | "onClick"> & DataAttributes) {
  const [checking, setChecking] = useState(false);

  async function handleClick(event: MouseEvent<HTMLAnchorElement>) {
    if (!guarded || event.defaultPrevented || event.button !== 0 || event.metaKey || event.ctrlKey || event.shiftKey || event.altKey) return;
    event.preventDefault();
    if (checking) return;
    setChecking(true);
    try {
      const response = await fetch(href, { method: "HEAD", credentials: "same-origin", cache: "no-store" });
      const locked = response.headers.get("x-share-locked") === "1";
      if (locked || response.headers.get("x-share-exhausted") === "1") {
        // A full page load on purpose: the download route answers a followed link with a 303 to this same URL,
        // so both paths land on the server-rendered password form.
        // eslint-disable-next-line @next/next/no-location-assign-relative-destination
        window.location.assign(`/share/${encodeURIComponent(token)}${locked ? "?relock=1" : ""}`);
        return;
      }
    } catch {
      // No answer: the download below reports what is wrong, as it did before.
    } finally {
      setChecking(false);
    }
    // An attachment: the download starts and this page stays.
    window.location.assign(href);
  }

  return (
    <a href={href} download onClick={(event) => void handleClick(event)} aria-busy={checking || undefined} {...rest}>
      {children}
    </a>
  );
}
