import type { ReactNode } from "react";

import { listHandbook } from "@/lib/handbook";

import { DocsNav } from "./docs-nav";
import "./docs.css";

export default async function DocsLayout({ children }: { children: ReactNode }) {
  const pages = await listHandbook();
  return (
    <div className="grid gap-8 md:grid-cols-[14rem_minmax(0,1fr)]">
      <aside className="md:sticky md:top-6 md:self-start">
        <DocsNav pages={pages.map(({ slug, title }) => ({ slug, title }))} />
      </aside>
      <div className="min-w-0">{children}</div>
    </div>
  );
}
