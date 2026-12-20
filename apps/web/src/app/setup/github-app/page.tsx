import type { Metadata } from "next";
import Link from "next/link";
import { redirect } from "next/navigation";

import { Badge, ErrorNotice } from "@/components/ui";
import { errorMessage } from "@/lib/errors";
import { api } from "@/lib/rpc";
import { getSession } from "@/lib/session";
import { getThemeMode } from "@/lib/theme";

import { PemHandoff } from "../client";
import { primaryBtn, secondaryBtn } from "../styles";
import { SetupFrame, StepCard, StepHeading, StepLayout, AsideCard, type RailStep } from "../frame";
import { STEPS } from "../steps";

export const metadata: Metadata = { title: "GitHub App created" };
export const dynamic = "force-dynamic";

type Props = { searchParams: Promise<{ code?: string; state?: string }> };

/**
 * Where GitHub sends an owner back after creating the App from the setup wizard. The code is exchanged once
 * (single-use state), the App ID is saved for the organization, and the private key is shown here once:
 * Charthouse never stores it, and reloading can't show it again.
 */
export default async function SetupGithubAppPage({ searchParams }: Props) {
  const [theme, { code, state }, session] = await Promise.all([getThemeMode(), searchParams, getSession()]);
  if (!session) redirect("/sign-in?next=/setup");
  let app: Awaited<ReturnType<ReturnType<typeof api>["gitops"]["githubAppConvert"]>> | null = null;
  let error: string | null = null;
  if (!code || !state) error = "GitHub opens this page after it creates the App. Start from Setup → Git provider.";
  else {
    try {
      app = await api().gitops.githubAppConvert({ code, state });
    } catch (err) {
      error = errorMessage(err);
    }
  }
  const steps: RailStep[] = STEPS.map((s) => ({ id: s.id, state: s.id === "owner" ? "done" : "todo", note: s.id === "git" && app ? "GitHub App · 1 of 3 done" : undefined }));
  return (
    <SetupFrame theme={theme} stepLabel="Step 2 of 7" steps={steps} active="git" linkable>
      <StepLayout aside={<AsideCard title="Only once">This is the only time anyone sees this key. If it&apos;s lost, generate a new one in the App&apos;s settings on GitHub and mount that instead.</AsideCard>}>
        <StepHeading title={app ? `GitHub App ${app.name} created` : "Charthouse GitHub App"}>{app ? "Put the private key in your secret store now. The App ID is saved; it isn't a secret." : undefined}</StepHeading>
        {!app ? (
          <>
            <ErrorNotice>{error}</ErrorNotice>
            <Link href="/setup?step=git" className={`${secondaryBtn} self-start`}>
              Back to Git provider
            </Link>
          </>
        ) : (
          <>
            <StepCard title="Put the private key in your secret store" pill={<Badge tone="warning">Shown once</Badge>}>
              <p className="text-muted">
                App ID <span className="font-mono text-fg">{app.appId}</span> (<span className="font-mono text-fg">{app.slug}</span>), saved for this organization.
              </p>
              <PemHandoff pem={app.pem} slug={app.slug} />
            </StepCard>
            <StepCard title="Install the App on your GitOps repo">
              <p className="text-muted">Pick &quot;Only select repositories&quot; and choose the repo Flux or Argo CD watches. Nothing else.</p>
              <a href={app.installUrl} target="_blank" rel="noreferrer" className={`${secondaryBtn} justify-self-start`}>
                Install on GitHub
              </a>
            </StepCard>
            <div className="flex justify-end">
              <Link href="/setup?step=git&provider=github" className={primaryBtn}>
                I&apos;ve stored the key: run the live checks
              </Link>
            </div>
          </>
        )}
      </StepLayout>
    </SetupFrame>
  );
}
