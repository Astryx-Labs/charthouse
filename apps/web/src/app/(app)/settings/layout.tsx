import type { ReactNode } from "react";

import { SettingsSubNav } from "./settings-sub-nav";

export default function SettingsLayout({ children }: { children: ReactNode }) {
  return (
    <div className="grid grid-cols-[minmax(0,1fr)] gap-6 md:grid-cols-[13rem_minmax(0,1fr)] md:gap-8">
      <aside className="min-w-0 md:sticky md:top-20 md:self-start">
        <SettingsSubNav />
      </aside>
      <div className="min-w-0 max-w-5xl">{children}</div>
    </div>
  );
}
