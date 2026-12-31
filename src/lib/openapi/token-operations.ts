import routeCatalog from "@/generated/route-catalog.json";
import inputHints from "@/generated/token-input-hints.json";
import { confirmationFor } from "@/lib/operations/confirmation";
import { tokenOperationsFor, type TokenOperation } from "./token-operation-policy";

export type { TokenOperation } from "./token-operation-policy";

const operations = tokenOperationsFor(routeCatalog.apiRoutes);
const inputs: Record<string, { body?: string; query?: string }> = inputHints;

export function listTokenOperations(): TokenOperation[] {
  return operations;
}

export function pathParameters(path: string): string[] {
  return Array.from(path.matchAll(/\[(\w+)\]/g), match => match[1]!);
}

/** Parameter names and the declared input types. The route still validates values and cross-field rules. */
export function tokenInputHint({ method, path }: TokenOperation) {
  const params = pathParameters(path);
  const fields = inputs[method + " " + path];
  const confirmation = confirmationFor(method, path);
  if (!params.length && !fields && !confirmation) return undefined;
  return { ...(params.length && { params }), ...fields, ...(confirmation && { confirmation }) };
}
