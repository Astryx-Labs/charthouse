import type { Metadata } from "next";
import { redirect } from "next/navigation";

import { Logo } from "@/components/brand";
import { ThemeSwitcher } from "@/components/theme-switcher";
import { getAuthOptions, getNeedsOwner, getSession } from "@/lib/session";
import { getThemeMode } from "@/lib/theme";

import { SignInForm } from "./sign-in-form";

export const metadata: Metadata = { title: "Sign in" };
export const dynamic = "force-dynamic";

type Props = { searchParams: Promise<{ next?: string; error?: string }> };

export default async function SignInPage({ searchParams }: Props) {
  const [theme, options, viewer, { next, error }] = await Promise.all([getThemeMode(), getAuthOptions(), getSession(), searchParams]);
  if (viewer && process.env.MOCK_API !== "1") redirect("/");
  // A fresh install has nobody to sign in yet: the first owner is created at /setup with the setup code.
  if (await getNeedsOwner()) redirect("/setup");

  return (
    <div className="relative flex min-h-dvh flex-col items-center justify-center px-6 py-12">
      <div className="absolute top-4 right-4">
        <ThemeSwitcher initial={theme} />
      </div>
      <div className="w-full max-w-sm space-y-6">
        <div className="text-center">
          <Logo width={220} />
          <p className="mt-3 text-muted">Sign in to manage charts, CRDs and rollouts.</p>
        </div>
        <SignInForm sso={options.sso} next={next} ssoError={typeof error === "string" ? error : undefined} />
        <p className="text-center text-muted">{options.signUp ? "New here? Ask for an account or sign up." : "Access is by invitation. Ask an admin of your organization."}</p>
      </div>
    </div>
  );
}
