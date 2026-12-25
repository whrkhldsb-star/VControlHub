"use client";

/** What the status board's management panels share. */
import { Switch } from "@/components/ui-primitives";
import { ApiError } from "@/lib/http/api-client";

export type T = (key: string, vars?: Record<string, string | number>) => string;

/** The shared Switch only carries an aria-label; show the label as text too. */
export function SwitchRow({ checked, onChange, label }: { checked: boolean; onChange: (value: boolean) => void; label: string }) {
  return (
    <div className="flex items-center gap-3 text-sm">
      <Switch checked={checked} onCheckedChange={onChange} label={label} />
      <span aria-hidden>{label}</span>
    </div>
  );
}

export function errorText(error: unknown) {
  return error instanceof ApiError || error instanceof Error ? error.message : String(error);
}
