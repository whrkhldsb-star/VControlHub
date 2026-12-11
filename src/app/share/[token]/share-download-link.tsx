"use client";

import { useState, type AnchorHTMLAttributes, type MouseEvent, type ReactNode } from "react";

type DataAttributes = { [key: `data-${string}`]: string | boolean | undefined };

/**
 * A download link of a password-protected share.
 *
 * The unlock lasts half an hour without a download. A link clicked after that
 * used to save (or show) the server's JSON error. Before starting the download
 * the link asks whether the unlock still stands, and goes back to the password
 * form when it does not (S3-P2-6). Without a password, or without JavaScript,
 * it is an ordinary link.
 */
export function ShareDownloadLink({ href, token, guarded, children, ...rest }: {
  href: string;
  token: string;
  /** The share has a password: check the unlock before downloading. */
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
      if (response.headers.get("x-share-locked") === "1") {
        // A full page load on purpose: the download route answers a followed link with a 303 to this same URL,
        // so both paths land on the server-rendered password form.
        // eslint-disable-next-line @next/next/no-location-assign-relative-destination
        window.location.assign(`/share/${encodeURIComponent(token)}?relock=1`);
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
