"use client";

import { useEffect, useRef } from "react";
import { UI_INPUT } from "@/lib/ui/classes";

/** This tab's session storage: the name typed into the last sign-in that came back refused. */
export const REMEMBERED_LOGIN_USERNAME_KEY = "vch.login.username";

function tabStorage(): Storage | null {
  try {
    return window.sessionStorage;
  } catch {
    return null;
  }
}

/**
 * The user name of the sign-in form. A refused sign-in comes back as a new page (the form posts to
 * /api/login, which redirects), and the name had to be typed again with the password. It is kept in this tab's
 * session storage when the form is sent and put back only when the page returns with an error — the address
 * never carries it — and the cursor then goes to the password, the field to type again.
 */
export function LoginUsernameField({ label, placeholder, restoreAfterFailure }: {
  label: string;
  placeholder: string;
  /** The page shows a refusal of the last sign-in. */
  restoreAfterFailure: boolean;
}) {
  const ref = useRef<HTMLInputElement>(null);
  useEffect(() => {
    const input = ref.current;
    if (!input) return;
    const storage = tabStorage();
    let firstField = input;
    try {
      const remembered = storage?.getItem(REMEMBERED_LOGIN_USERNAME_KEY) ?? "";
      if (restoreAfterFailure && remembered && !input.value) {
        input.value = remembered;
        firstField = input.form?.querySelector<HTMLInputElement>("input[name='password']") ?? input;
      } else if (!restoreAfterFailure) {
        // A fresh page: nothing of an earlier attempt stays behind.
        storage?.removeItem(REMEMBERED_LOGIN_USERNAME_KEY);
      }
    } catch {
      // Storage refused (a private window): the field simply starts empty.
    }
    // On a phone, focusing an input on arrival can scroll the language switch away and open the keyboard.
    if (document.activeElement === document.body && !window.matchMedia?.("(max-width: 1023px), (pointer: coarse)").matches) {
      firstField.focus({ preventScroll: true });
    }
    const form = input.form;
    const remember = () => {
      try {
        storage?.setItem(REMEMBERED_LOGIN_USERNAME_KEY, input.value.trim().slice(0, 256));
      } catch {
        // Not kept: nothing to put back after a refusal.
      }
    };
    form?.addEventListener("submit", remember);
    return () => form?.removeEventListener("submit", remember);
  }, [restoreAfterFailure]);
  return (
    <>
      <label className="ui-label" htmlFor="username">
        {label}
      </label>
      <input
        ref={ref}
        data-input
        id="username"
        name="username"
        type="text"
        required
        autoCapitalize="none"
        spellCheck={false}
        placeholder={placeholder}
        autoComplete="username"
        className={UI_INPUT}
      />
    </>
  );
}
