"use client";

import { createContext } from "react";

import type { ToastContextValue } from "./toast-provider";

/**
 * The toast queue, apart from its provider: `ActionButton` tells a blocked button's reason through it, and the
 * provider renders its toasts with `ActionButton`. Outside a provider it is null.
 */
export const ToastContext = createContext<ToastContextValue | null>(null);
