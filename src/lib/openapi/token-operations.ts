import routeCatalog from "@/generated/route-catalog.json";
import { tokenOperationsFor, type TokenOperation } from "./token-operation-policy";

export type { TokenOperation } from "./token-operation-policy";

const operations = tokenOperationsFor(routeCatalog.apiRoutes);

export function listTokenOperations(): TokenOperation[] {
  return operations;
}
