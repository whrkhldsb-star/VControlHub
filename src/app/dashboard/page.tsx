import { DashboardContent } from "@/components/dashboard/dashboard-content";

export const dynamic = "force-dynamic";

export default async function DashboardPage() {
  return DashboardContent({ sessionPath: "/dashboard" });
}
