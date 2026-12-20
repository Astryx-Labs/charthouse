import type { Metadata } from "next";

import { PageHeader, Panel } from "@/components/ui";

import { RegisterForm } from "./register-form";

export const metadata: Metadata = { title: "Register cluster" };

export default function RegisterClusterPage() {
  // Where agents send reports: the API, as the cluster sees it. In-cluster installs usually override this.
  const hubUrl = process.env.AGENT_HUB_URL ?? process.env.API_URL ?? "http://localhost:3001";
  return (
    <div className="space-y-6">
      <PageHeader
        crumbs={[
          { href: "/fleet", label: "Clusters" },
          { href: "/fleet/new", label: "Register" },
        ]}
        title="Register a cluster"
        subtitle="The spoke agent runs in the cluster, reads releases and CRDs (read-only), and reports to Charthouse over an outbound connection. Charthouse never stores a kubeconfig."
      />
      <Panel className="max-w-3xl">
        <RegisterForm hubUrl={hubUrl} />
      </Panel>
    </div>
  );
}
