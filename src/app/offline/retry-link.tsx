"use client";

import { useState } from "react";

export function RetryLink({ label, busyLabel }: { label: string; busyLabel: string }) {
  const [retrying, setRetrying] = useState(false);

  // The empty href also retries the requested address in the script-free cached document.
  return (
    <a
      href=""
      role="button"
      data-action-button=""
      data-variant="primary"
      data-size="lg"
      aria-busy={retrying}
      onClick={(event) => {
        event.preventDefault();
        setRetrying(true);
        window.location.reload();
      }}
    >
      {retrying ? busyLabel : label}
    </a>
  );
}
