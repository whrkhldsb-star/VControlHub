import { sessionHasPermission } from "@/lib/auth/authorization";
import { requirePagePermission } from "@/lib/auth/page-guard";
import { listKnowledgeCustomers } from "@/lib/ai/page-service";
import { KnowledgeClient } from "./knowledge-client";

export const dynamic = "force-dynamic";

export default async function KnowledgePage() {
  const session = await requirePagePermission("ai:chat", { redirectTo: "/knowledge" });
  const canManage = sessionHasPermission(session, "ai:manage");
  // A knowledge base belongs to one customer. An account working across all customers has none selected, so the
  // create form offers the customers to choose from (it used to fail with a permission error).
  const needsCustomer = !session.currentTeamId;
  const customers = await listKnowledgeCustomers(session);
  return <KnowledgeClient canManage={canManage} needsCustomer={needsCustomer} customers={customers} />;
}
