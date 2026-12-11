import { z } from "zod";
import { COST_BUDGET_PERIOD_VALUES, COST_CATEGORY_VALUES, COST_CURRENCY_VALUES } from "@/lib/cost/types";

const fields = z.object({
  name: z.string(), category: z.enum(COST_CATEGORY_VALUES), limitAmount: z.string(), currency: z.enum(COST_CURRENCY_VALUES),
  period: z.string().refine(value => COST_BUDGET_PERIOD_VALUES.some(period => period === value)), alertThresholdPercent: z.number(),
});
export type BudgetFormValues = z.infer<typeof fields>;
const storedDraft = z.object({
  expectedTeamId: z.string().nullable(), form: fields,
  // Keep the original values as well as the ID: a later reload must still PATCH only what the user edited.
  editing: fields.extend({ id: z.string() }).nullable(),
});
export type BudgetDraft = Omit<z.infer<typeof storedDraft>, "expectedTeamId"> & { expectedTeamId?: string | null };

function key(userId: string, team: string | null) {
  return `vch:budget-draft:v1:${JSON.stringify([userId, team])}`;
}

export function restoreBudgetDraft(userId: string, team: string | null): BudgetDraft | undefined {
  try {
    const raw = sessionStorage.getItem(key(userId, team));
    if (!raw) return;
    const result = storedDraft.safeParse(JSON.parse(raw));
    if (result.success && result.data.expectedTeamId === team) return result.data;
  } catch { /* Storage may be disabled in this tab. */ }
}

export function persistBudgetDraft(userId: string | undefined, draft: BudgetDraft, remove = false) {
  if (!userId || draft.expectedTeamId === undefined) return;
  try {
    const storageKey = key(userId, draft.expectedTeamId);
    const value = JSON.stringify(storedDraft.parse(draft));
    if (!remove) sessionStorage.setItem(storageKey, value);
    // An earlier save can finish after a newer draft was typed, even across remounts.
    else if (sessionStorage.getItem(storageKey) === value) sessionStorage.removeItem(storageKey);
  } catch { /* Keep the in-memory form usable when storage is unavailable. */ }
}
