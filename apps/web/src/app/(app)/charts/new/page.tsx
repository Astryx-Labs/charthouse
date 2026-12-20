import type { Metadata } from "next";

import { PageHeader } from "@/components/ui";

import { NewChartForm } from "./new-chart-form";

export const metadata: Metadata = { title: "New chart" };

export default function NewChartPage() {
  return (
    <div className="space-y-6">
      <PageHeader
        crumbs={[
          { href: "/charts", label: "Charts" },
          { href: "/charts/new", label: "New chart" },
        ]}
        title="New chart"
        subtitle="Start from one of our templates. Charthouse writes Chart.yaml, values.yaml and the templates as a draft you edit, lint and publish as 0.1.0."
      />
      <NewChartForm />
    </div>
  );
}
