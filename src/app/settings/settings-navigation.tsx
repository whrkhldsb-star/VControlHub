import { useCallback, useState, type SyntheticEvent } from "react";
import { SETTINGS_SCHEMA } from "./field-schema";

/** Which sections are open: each starts as its schema says, and a section the page reveals opens. */
export function useSettingsNavigation(reveal?: { id: string } | null) {
  const [openSections, setOpenSections] = useState<Record<string, boolean>>(() =>
    Object.fromEntries(SETTINGS_SCHEMA.map((s) => [s.id, s.defaultOpen])),
  );
  const [lastReveal, setLastReveal] = useState<typeof reveal>();
  if (reveal !== lastReveal) {
    setLastReveal(reveal);
    if (reveal && SETTINGS_SCHEMA.some(s => s.id === reveal.id)) {
      setOpenSections(prev => ({ ...prev, [reveal.id]: true }));
    }
  }

  const handleToggle = useCallback(
    (id: string) => (event: SyntheticEvent<HTMLDetailsElement>) => {
      const isOpen = (event.currentTarget as HTMLDetailsElement)?.open ?? false;
      setOpenSections((prev) => ({ ...prev, [id]: isOpen }));
    },
    [],
  );

  return { openSections, handleToggle };
}
