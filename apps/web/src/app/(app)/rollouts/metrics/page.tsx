import type { Metadata } from "next";

import { ErrorNotice, PageHeader } from "@/components/ui";
import { errorMessage } from "@/lib/errors";
import { api } from "@/lib/rpc";

import { Dashboard } from "./dashboard";

export const metadata: Metadata = { title: "Delivery metrics" };
export const dynamic = "force-dynamic";

export default async function DeliveryMetricsPage() {
  let metrics: Awaited<ReturnType<ReturnType<typeof api>["metrics"]["overview"]>> | null = null;
  let error: string | null = null;
  try {
    metrics = await api().metrics.overview();
  } catch (err) {
    error = errorMessage(err);
  }
  return (
    <div className="space-y-6">
      <PageHeader
        title="Delivery metrics"
        subtitle="Rollout activity, success and time to done, CRD drift and release currency across the fleet."
        crumbs={[{ href: "/rollouts", label: "Rollouts" }]}
      />
      {error && <ErrorNotice>{error}</ErrorNotice>}
      {metrics && <Dashboard m={metrics} />}
    </div>
  );
}
